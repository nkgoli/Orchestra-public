/**
 * ADR-360 step 4: reads a design at the revision a phase review shows, through the service's
 * design route. The design client loads with the first read, so the chat carries none of it until
 * a review shows a design. ADR-389 stage B: the reader also reads the pictures a design shows.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectDesignView, ProjectDesignsPort } from "../core/project-designs.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

/** Reads one design at a revision, to draw its screens; ADR-389 stage B: and, when it can, one picture the design shows. */
export type LoadDesign = ((name: string, revision: number, signal: AbortSignal) => Promise<ProjectDesignView>) & {
  readonly screenImage?: (name: string, revision: number, screen: string, signal: AbortSignal) => Promise<Blob>;
  readonly picture?: (image: string, signal: AbortSignal) => Promise<Blob>;
};

/** A design at a revision while it is shown: undefined while it is read or skipped, null when it cannot be read. */
export function useDesignView(load: LoadDesign | undefined, name: string, revision: number, skip = false): ProjectDesignView | null | undefined {
  const [view, setView] = useState<ProjectDesignView | null>();
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    setView(undefined);
    const current = loadRef.current;
    if (skip) return undefined;
    if (current === undefined) {
      setView(null);
      return undefined;
    }
    const abort = new AbortController();
    void current(name, revision, abort.signal).then((read) => { if (!abort.signal.aborted) setView(read); },
      () => { if (!abort.signal.aborted) setView(null); });
    return () => abort.abort();
  }, [name, revision, skip]);
  return view;
}

/** A design reader for the project, or none without a connection or a project. */
export function useDesignLoader(bootstrap: ConnectionBootstrap | undefined, projectId: string | undefined): LoadDesign | undefined {
  return useMemo(() => {
    if (bootstrap === undefined || projectId === undefined) return undefined;
    let client: Promise<ProjectDesignsPort> | undefined;
    // A failed load is tried again with the next read.
    const loaded = () => client ??= import("../client/project-designs.js").then(({ ProjectDesignClient }) => new ProjectDesignClient(bootstrap),
      (error: unknown) => { client = undefined; throw error; });
    const load = async (name: string, revision: number, signal: AbortSignal) => (await loaded()).read(projectId, name, signal, revision);
    return Object.assign(load, {
      screenImage: async (name: string, revision: number, screen: string, signal: AbortSignal) => {
        const port = await loaded();
        if (port.screenImage === undefined) throw new Error("PROJECT_DESIGN_IMAGE_UNAVAILABLE");
        return port.screenImage(projectId, name, { revision, screen }, signal);
      },
      picture: async (image: string, signal: AbortSignal) => {
        const port = await loaded();
        if (port.image === undefined) throw new Error("PROJECT_DESIGN_IMAGE_UNAVAILABLE");
        return port.image(projectId, image, signal);
      },
    });
  }, [bootstrap, projectId]);
}
