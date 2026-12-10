/** Keep the selected light, dark or system theme in a best-effort browser preference and synchronize renderer and native chrome. */

import { useCallback, useState } from "react";
import { synchronizeNativeAppearance } from "../shell/runtime.js";

/** The saved choice; "system" follows the computer's light or dark setting. */
export type AppearanceMode = "light" | "dark" | "system";

export const APPEARANCE_STORAGE_KEY = "orchestra.appearance.v1";

let applied: AppearanceMode = "system";

/** Return browser local storage when accessible, treating unavailable or denied storage as absent. */
function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** Recognize a stored light or dark choice; anything else follows the system. */
export function readAppearance(
  storage: Pick<Storage, "getItem"> | undefined = browserStorage(),
): AppearanceMode {
  try {
    const saved = storage?.getItem(APPEARANCE_STORAGE_KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

/** Ask the WebView whether the computer is in dark mode; absent where it cannot answer. */
function systemDarkQuery(): MediaQueryList | undefined {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)");
  } catch {
    return undefined;
  }
}

/** Apply renderer theme attributes and request matching native chrome; "system" reads as light when unknown. */
export function applyAppearance(
  appearance: AppearanceMode,
  root: HTMLElement | undefined =
    typeof document === "undefined" ? undefined : document.documentElement,
): void {
  if (root === undefined) return;
  applied = appearance;
  const theme = appearance === "system" ? systemDarkQuery()?.matches === true ? "dark" : "light" : appearance;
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
  const [appearance, setAppearanceState] = useState<AppearanceMode>(() =>
    readAppearance(),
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
