/**
 * Plan mode and Design mode fill the canvas, each loaded on demand, with the conversation docked
 * beside them (ADR-311, ADR-360). ADR-360 step 2: the design in view names the next message to the
 * Agent, and a design a message cites opens in Design mode on its screen.
 */
import { lazy, Suspense, useEffect, useState } from "react";
import type { DesignInView } from "../core/project-designs.js";
import type { DesignWorkspaceProps } from "./DesignWorkspace.js";
import type { PlanWorkspaceProps } from "./PlanWorkspace.js";

const PlanWorkspace = lazy(() => import("./PlanWorkspace.js"));
const DesignWorkspace = lazy(() => import("./DesignWorkspace.js"));

/** Plan mode: the planning board and the project's diagrams. */
export function PlanModePane(props: PlanWorkspaceProps) {
  return <Suspense fallback={null}><PlanWorkspace {...props} /></Suspense>;
}

/** Keeps the design in view while Design mode shows it, and opens a cited design there. */
export function useDesignConversation(projectId: string, designActive: boolean, openDesign: () => void) {
  const [inView, setInView] = useState<DesignInView>();
  const [focus, setFocus] = useState<{ readonly projectId: string; readonly name: string; readonly screenId?: string; readonly visit: number }>();
  // Design mode opened from the rail starts on the newest design, not the last one a message opened.
  useEffect(() => { if (!designActive) setFocus(undefined); }, [designActive]);
  return {
    inView: designActive ? inView : undefined,
    /** What Design mode takes: where it reports the design in view, and the design to open. */
    pane: { onDesignInView: setInView, focus: focus?.projectId === projectId ? focus : undefined },
    /** Opens a cited design in Design mode, on the screen a message names. */
    open: (name: string, screenId?: string): void => {
      if (!designActive) openDesign();
      setFocus((current) => ({ projectId, name, ...(screenId === undefined ? {} : { screenId }), visit: (current?.visit ?? 0) + 1 }));
    },
  };
}

/** Design mode, telling the conversation the design in view and opening the design a message cites. */
export function DesignModePane({ talk, ...props }: Omit<DesignWorkspaceProps, "onDesignInView" | "focus"> & { readonly talk: ReturnType<typeof useDesignConversation> }) {
  return <Suspense fallback={null}><DesignWorkspace {...props} {...talk.pane} /></Suspense>;
}
