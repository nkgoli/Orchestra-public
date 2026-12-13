/** Check palette persistence, native title-bar schemes and changes to the computer's appearance. */

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { synchronizeNativeAppearance } from "../../shell/runtime.js";
import {
  APPEARANCE_STORAGE_KEY,
  applyAppearance,
  initializeAppearance,
  readAppearance,
  useAppearance,
} from "../appearance.js";
import { assertUICase } from "../../tests/scenario-case.js";

vi.mock("../../shell/runtime.js", () => ({
  synchronizeNativeAppearance: vi.fn(),
}));

/** Clear saved preferences, system stubs and observed appearance after each case. */
const resetAppearance = () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(synchronizeNativeAppearance).mockClear();
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  document.documentElement.style.colorScheme = "";
  Reflect.deleteProperty(window, "matchMedia");
};

/** Stand in for the computer's dark-mode setting, returning a switch that fires its change event. */
function stubSystemDarkMode(dark: boolean): (next: boolean) => void {
  const listeners: Array<() => void> = [];
  const query = {
    get matches() { return dark; },
    addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
  };
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => query });
  return (next) => { dark = next; listeners.forEach((listener) => listener()); };
}

/** Both light palettes use light native chrome and controls. */
function expectPalette(palette: "graphite" | "paper" | "dark") {
  const scheme = palette === "dark" ? "dark" : "light";
  expect(document.documentElement.dataset.palette).toBe(palette);
  expect(document.documentElement.dataset.theme).toBe(scheme);
  expect(document.documentElement.style.colorScheme).toBe(scheme);
  expect(synchronizeNativeAppearance).toHaveBeenLastCalledWith(scheme);
}

it("UI-157/NFR-MNT-001: appearance scenario", async () => {
  const fixtures = { before: [], after: [resetAppearance] };
  await assertUICase("Missing, unknown, denied and legacy light preferences default to Graphite", () => {
    const setSystemDark = stubSystemDarkMode(true);
    expect(initializeAppearance()).toBe("graphite");
    expectPalette("graphite");
    setSystemDark(false);
    setSystemDark(true);
    expect(synchronizeNativeAppearance).toHaveBeenCalledTimes(1);
    for (const saved of ["sepia", "light"]) {
      window.localStorage.setItem(APPEARANCE_STORAGE_KEY, saved);
      expect(readAppearance()).toBe("graphite");
      expect(window.localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(saved);
    }
    expect(readAppearance({ getItem: () => { throw new Error("Storage denied"); } })).toBe("graphite");
  }, fixtures);

  await assertUICase("System uses Graphite when the computer setting cannot be read", () => {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, "system");
    expect(initializeAppearance()).toBe("system");
    expectPalette("graphite");
  }, fixtures);

  await assertUICase("System follows changes only while selected", () => {
    const setSystemDark = stubSystemDarkMode(true);
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, "system");
    expect(initializeAppearance()).toBe("system");
    expectPalette("dark");
    setSystemDark(false);
    expectPalette("graphite");
    expect(readAppearance()).toBe("system");
    for (const palette of ["paper", "graphite", "dark"] as const) {
      applyAppearance(palette);
      vi.mocked(synchronizeNativeAppearance).mockClear();
      setSystemDark(true);
      setSystemDark(false);
      expect(synchronizeNativeAppearance).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.palette).toBe(palette);
    }
    applyAppearance("system");
    expectPalette("graphite");
    setSystemDark(true);
    expectPalette("dark");
  }, fixtures);

  await assertUICase("Restores each explicit palette and aligns the native title bar before render", () => {
    for (const palette of ["dark", "paper", "graphite"] as const) {
      window.localStorage.setItem(APPEARANCE_STORAGE_KEY, palette);
      expect(initializeAppearance()).toBe(palette);
      expectPalette(palette);
    }
  }, fixtures);

  await assertUICase("A denied write keeps the choice in this window when Settings reopens", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    initializeAppearance();
    const root = createRoot(document.createElement("div"));
    let settings: ReturnType<typeof useAppearance>;
    function Settings() {
      settings = useAppearance();
      return null;
    }
    try {
      act(() => root.render(createElement(Settings)));
      const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage denied"); });
      act(() => settings.setAppearance("paper"));
      expect(write).toHaveBeenCalledWith(APPEARANCE_STORAGE_KEY, "paper");
      expectPalette("paper");
      act(() => root.render(createElement(Settings, { key: "reopened" })));
      expect(settings!.appearance).toBe("paper");
      write.mockRestore();
      act(() => settings.setAppearance("graphite"));
      expect(window.localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe("graphite");
      expectPalette("graphite");
    } finally {
      act(() => root.unmount());
    }
  }, fixtures);
}, 120_000);
