/** Checks model metrics retain their units, missing values, and dialog focus behavior. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { ModelMetricsButton } from "../ModelMetrics.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Mounts the metrics dialog fixture with React act support. */
const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
};

/** Unmounts the dialog and restores the stubbed act environment. */
const scenarioFixture1 = () => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); };

it("UI-157/NFR-MNT-001: model-metrics scenario", async () => {
  await assertUICase("P10UX-31/UI-157: metric disclosure separates index scores, percent, characters/s and API prices without selection", () => {
    const metrics = { reasoningIndex: 58.66, codingIndex: 49.03, agentIndex: 46.37, gpqaPercent: 96, contextTokens: 1050000,
      outputCharactersPerSecond: 113.7, apiInputUsdPerMillion: 10, apiOutputUsdPerMillion: 50,
      sourceUrl: "https://llm-stats.com/", sourceLabel: "LLM Stats", checkedAt: "2026-09-07T00:00:00.000Z" };

    act(() => root.render(<ModelMetricsButton label="GPT-6 Astra" metrics={metrics} />));
    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    trigger.focus(); act(() => trigger.click());
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    const values = [...dialog.querySelectorAll("dd")].map((entry) => entry.textContent);
    expect(values).toEqual(["58.7", "49.0", "46.4", "96.0%", "1,050,000 tokens", "114 characters/s", "$10.00 USD", "$50.00 USD"]);
    expect(dialog.textContent).toContain("SWE · —");
    expect(dialog.textContent).toContain("not your subscription cost");
    expect(dialog.textContent).not.toContain("49.0%");
    // Settings listens on window: a native Escape must reach only the top dialog.
    const parentEscape = vi.fn();
    window.addEventListener("keydown", parentEscape);
    try {

      act(() => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(parentEscape).not.toHaveBeenCalled();
    } finally { window.removeEventListener("keydown", parentEscape); }

    act(() => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10UX-31/NFR-UX-001: missing metrics and provider defaults are never represented as zero", () => {

    act(() => root.render(<ModelMetricsButton label="Local quantization" />));

    act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(container.querySelector("dialog")?.textContent).toContain("Local quantizations and unlisted variants");
    expect(container.querySelector("dialog")?.textContent).not.toContain("0.0%");

    act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));

    act(() => root.render(<ModelMetricsButton label="Auto" providerSelected />));

    act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(container.querySelector("dialog")?.textContent).toContain("SWE · Varies");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}, 120_000);
