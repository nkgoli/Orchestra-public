/** Checks explicit theme persistence, initial DOM appearance, and forwarding to the mocked native title-bar port. */

import { it, expect, vi } from "vitest";
import { synchronizeNativeAppearance } from "../../shell/runtime.js";
import {
  APPEARANCE_STORAGE_KEY,
  applyAppearance,
  initializeAppearance,
  readAppearance,
} from "../appearance.js";
import { assertUICase } from "../../tests/scenario-case.js";

vi.mock("../../shell/runtime.js", () => ({
  synchronizeNativeAppearance: vi.fn(),
}));

/** Clears saved appearance, DOM theme state, the system dark-mode stub and native-call observations after each case. */
const scenarioFixture0 = () => {
  vi.mocked(synchronizeNativeAppearance).mockClear();
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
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

it("UI-157/NFR-MNT-001: appearance scenario", async () => {
  {
    await assertUICase("Missing or unknown preferences match the system", () => {
        expect(readAppearance(window.localStorage)).toBe("system");
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, "sepia");
        expect(readAppearance(window.localStorage)).toBe("system");
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, "light");
        expect(readAppearance(window.localStorage)).toBe("light");
      }, { before: [], after: [scenarioFixture0] });

    await assertUICase("Match system shows light where the computer's setting cannot be read", () => {
        expect(initializeAppearance(window.localStorage)).toBe("system");
        expect(document.documentElement.dataset.theme).toBe("light");
        expect(synchronizeNativeAppearance).toHaveBeenCalledWith("light");
      }, { before: [], after: [scenarioFixture0] });

    await assertUICase("Match system follows the computer into and out of dark mode, and stops once a theme is chosen", () => {
        const setSystemDark = stubSystemDarkMode(true);
        expect(initializeAppearance(window.localStorage)).toBe("system");
        expect(document.documentElement.dataset.theme).toBe("dark");
        expect(document.documentElement.style.colorScheme).toBe("dark");
        setSystemDark(false);
        expect(document.documentElement.dataset.theme).toBe("light");
        applyAppearance("dark");
        setSystemDark(false);
        expect(document.documentElement.dataset.theme).toBe("dark");
        applyAppearance("system");
        expect(document.documentElement.dataset.theme).toBe("light");
      }, { before: [], after: [scenarioFixture0] });

    await assertUICase("restores the explicit dark preference before the workspace renders", () => {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, "dark");

        expect(initializeAppearance(window.localStorage)).toBe("dark");
        expect(document.documentElement.dataset.theme).toBe("dark");
        expect(document.documentElement.style.colorScheme).toBe("dark");
      }, { before: [], after: [scenarioFixture0] });

    await assertUICase("applies an explicit light or dark choice as chosen", () => {
        applyAppearance("dark");
        expect(document.documentElement.dataset.theme).toBe("dark");

        applyAppearance("light");
        expect(document.documentElement.dataset.theme).toBe("light");
        expect(document.documentElement.style.colorScheme).toBe("light");
      }, { before: [], after: [scenarioFixture0] });

    await assertUICase("asks the platform shell to align the native title bar", () => {
        applyAppearance("dark");
        expect(synchronizeNativeAppearance).toHaveBeenCalledWith("dark");
      }, { before: [], after: [scenarioFixture0] });
  }
}, 120_000);
