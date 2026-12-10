/** Keep native Preview visibility below the shell interaction layer when dialogs, setup or absent preview hosts would otherwise be obscured. */
import { useEffect, useLayoutEffect } from "react";

import type {
  DeliveryPreviewWebviewPort,
  DesignViewWebviewPort,
} from "../shell/ports.js";

/** Only the native hide/close capabilities needed to subordinate Preview to shell visibility. */
interface PreviewShell {
  readonly webview: Pick<DeliveryPreviewWebviewPort, "close" | "setShellObscured">;
}

/** Keeps the native Preview surface subordinate to the React workspace shell. */
export function usePreviewShellLifecycle(
  projectId: string,
  screen: "setup" | "workspace",
  dialogOpen: boolean,
  previewHostVisible: boolean,
  preview: PreviewShell | undefined,
): void {

  useLayoutEffect(() => {
    if (preview === undefined) return;
    // The gate is global by design: the currently visible native child may belong
    // to the previously selected project and a project-fenced close cannot hide it.
    // Native child WebViews paint above the renderer, so the gate also follows the
    // actual Preview host instead of assuming every workspace screen owns one.
    void preview.webview
      .setShellObscured(
        screen !== "workspace" || dialogOpen || !previewHostVisible,
      )
      .catch(() => undefined);
  }, [dialogOpen, preview, previewHostVisible, screen]);

  useEffect(() => {
    if (screen !== "setup" || preview === undefined) return;
    // Team setup has no Preview host. Close a stale native child before it can
    // paint above a setup editor while React completes the pane transition.
    void preview.webview.close(projectId).catch(() => undefined);
  }, [preview, projectId, screen]);
}

/**
 * ADR-404: the same project-independent gate for the isolated design view, which also paints above the DOM. It hides while
 * the shell owns a dialog or setup, or Design mode is not shown, whichever project's view it is.
 */
export function useDesignViewShellLifecycle(
  designView: Pick<DesignViewWebviewPort, "setShellObscured"> | undefined,
  obscured: boolean,
): void {
  useLayoutEffect(() => {
    if (designView === undefined) return;
    void designView.setShellObscured(obscured).catch(() => undefined);
  }, [designView, obscured]);
}
