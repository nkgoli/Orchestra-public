/** Persist a palette when possible and keep the renderer and native title bar in the same light or dark mode. */

import { useCallback, useState } from "react";
import { synchronizeNativeAppearance } from "../shell/runtime.js";

/** The saved choice. System follows the computer and uses Graphite in light mode. */
export type AppearanceMode = "graphite" | "paper" | "dark" | "system";

export const APPEARANCE_STORAGE_KEY = "orchestra.appearance.v1";

let applied: AppearanceMode | undefined;

/** Return browser local storage when accessible, treating unavailable or denied storage as absent. */
function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** Read the saved choice. The former light setting and missing or unrecognized values use Graphite. */
export function readAppearance(
  storage: Pick<Storage, "getItem"> | undefined = browserStorage(),
): AppearanceMode {
  try {
    const saved = storage?.getItem(APPEARANCE_STORAGE_KEY);
    return saved === "paper" || saved === "dark" || saved === "system" ? saved : "graphite";
  } catch {
    return "graphite";
  }
}

/** Ask the WebView whether the computer is in dark mode. An unavailable setting resolves to light. */
function systemDarkQuery(): MediaQueryList | undefined {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)");
  } catch {
    return undefined;
  }
}

/** Apply the palette to the renderer and only its light or dark scheme to the native chrome. */
export function applyAppearance(
  appearance: AppearanceMode,
  root: HTMLElement | undefined =
    typeof document === "undefined" ? undefined : document.documentElement,
): void {
  if (root === undefined) return;
  applied = appearance;
  const palette = appearance === "system"
    ? (systemDarkQuery()?.matches ? "dark" : "graphite")
    : appearance;
  const theme = palette === "dark" ? "dark" : "light";
  root.dataset.palette = palette;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  synchronizeNativeAppearance(theme);
}

/** Apply the saved theme before rendering, follow the computer while "system" is chosen, and return the choice. */
export function initializeAppearance(
  storage: Pick<Storage, "getItem"> | undefined = browserStorage(),
): AppearanceMode {
  const appearance = readAppearance(storage);
  applyAppearance(appearance);
  systemDarkQuery()?.addEventListener("change", () => {
    if (applied === "system") applyAppearance("system");
  });
  return appearance;
}

/** Expose a reactive theme setter that remains usable when persistence fails. */
export function useAppearance(): {
  readonly appearance: AppearanceMode;
  readonly setAppearance: (appearance: AppearanceMode) => void;
} {
  // Reopening Settings should reflect the visible palette even if the last write was denied.
  const [appearance, setAppearanceState] = useState<AppearanceMode>(() =>
    applied ?? readAppearance(),
  );
  const setAppearance = useCallback((next: AppearanceMode): void => {
    try {
      browserStorage()?.setItem(APPEARANCE_STORAGE_KEY, next);
    } catch {
      // The in-memory choice remains useful when WebView storage is unavailable.
    }
    applyAppearance(next);
    setAppearanceState(next);
  }, []);
  return { appearance, setAppearance };
}
