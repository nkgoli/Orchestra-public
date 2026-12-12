import { useEffect } from "react";

/** Let focused dialogs, menu interactions and composition retain their keyboard controls. */
export function useProjectSearchShortcut(enabled: boolean, setSearching: (visible: boolean) => void) {
  useEffect(() => {
    if (!enabled) return;
    const open = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing ||
          event.key.toLowerCase() !== "k" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      setSearching(true);
    };
    window.addEventListener("keydown", open, true);
    return () => window.removeEventListener("keydown", open, true);
  }, [enabled, setSearching]);
}
