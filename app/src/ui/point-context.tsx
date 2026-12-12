/**
 * ADR-498: where the Preview pane reports the running app's element the human pointed at, so the next message to the Agent names it as
 * Design mode names the design in view (ADR-360 step 2). It is held above the project workspace, which the message box reads it from.
 * Outside a project workspace there is no reporter, and the pane offers no pointing.
 */
import { createContext, useContext, useState, type ReactNode } from "react";
import type { DesignInView } from "../core/project-designs.js";

/** Reports what the Preview has pointed at, or that it has let it go. */
export const PreviewInViewContext = createContext<((inView: DesignInView | undefined) => void) | undefined>(undefined);
const PreviewInViewValue = createContext<DesignInView | undefined>(undefined);

/** Holds the Preview's pointed element for the project workspace under it. */
export function PreviewInViewProvider({ children }: { readonly children: ReactNode }) {
  const [inView, setInView] = useState<DesignInView>();
  return (
    <PreviewInViewContext.Provider value={setInView}>
      <PreviewInViewValue.Provider value={inView}>{children}</PreviewInViewValue.Provider>
    </PreviewInViewContext.Provider>
  );
}

/** What the Preview has pointed at, for the message box. */
export function usePreviewInView(): DesignInView | undefined {
  return useContext(PreviewInViewValue);
}
