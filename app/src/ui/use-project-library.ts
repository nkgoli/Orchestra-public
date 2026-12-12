import { useEffect, useRef, useState } from "react";
import type { LibraryCollections, LibraryKind, LibraryView } from "@orchestra/schemas/wire/project-library";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { projectLibrary } from "../client/project-library.js";

export interface LibraryProps {
  connection: ConnectionBootstrap;
  projectId: string;
  onEditing: (value: boolean) => void;
}

/** Keep a refused edit on the screen. Never automatically rebase a stale form or replay an uncertain write. */
export function useProjectLibrary<K extends LibraryKind>(kind: K, { connection, projectId }: LibraryProps) {
  const [view, setView] = useState<LibraryView<K>>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const controller = useRef<AbortController | undefined>(undefined);
  const busy = useRef(false);
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    busy.current = true;
    setLoading(true); setError(""); setView(undefined);
    void projectLibrary(connection, projectId, kind, abort.signal).then(next => {
      if (!abort.signal.aborted) setView(next);
    }, () => {
      if (!abort.signal.aborted) setError("Couldn’t read the saved records. Try loading them again.");
    }).finally(() => { if (!abort.signal.aborted) { setLoading(false); busy.current = false; } });
    return () => abort.abort();
  }, [connection, projectId, kind, reload]);
  const save = async (items: LibraryCollections[K]) => {
    const signal = controller.current?.signal;
    if (busy.current || !signal || !view) return false;
    busy.current = true; setLoading(true); setError("");
    try {
      const saved = await projectLibrary(connection, projectId, kind, signal, { view, items });
      if (signal.aborted) return false;
      setView(saved);
      return true;
    } catch (failure) {
      if (!signal.aborted) {
        const reason = failure instanceof Error ? failure.message : "";
        setError(reason === "PROJECT_LIBRARY_CHANGED" ? "Another edit was saved. Copy your changes before reloading." :
          reason === "PROJECT_LIBRARY_INVALID" ? "Check the fields or remove older entries to make room." :
            "The save couldn’t be confirmed. Copy your changes and reload to check the saved version.");
      }
      return false;
    } finally {
      if (!signal.aborted) { setLoading(false); busy.current = false; }
    }
  };
  return { items: view?.items, save, loading, error, refresh: () => setReload(x => x + 1) };
}
