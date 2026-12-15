/** Connect explicit navigation actions to local tab factories; invalid file and browser coordinates are ignored before a view is opened. */
import { DELIVERY_PREVIEW_TAB, MEMORY_INSPECTOR_TAB, USAGE_DASHBOARD_TAB, WORK_HIERARCHY_TAB, browserTab, fileTab, type WorkspaceTab } from "../core/workspace-tabs.js";
import type { SubmittedOutputReference } from "../core/project-output.js";
import type { DeliveryPreviewClientPort } from "../core/delivery-preview.js";

/** UI-133/159/161, MEM-110: reveal local tabs without dispatching project work. */
export function workspaceTabNavigation({ openTab, openNewBrowser, setCollapsed, showChat, showWorkspace, launch, plan, design, map, start, preview }: {
  readonly openTab: (tab: WorkspaceTab) => void;
  readonly openNewBrowser: () => void;
  readonly setCollapsed: (collapsed: boolean) => void;
  readonly showChat: () => void;
  readonly showWorkspace: () => void;
  /** Marks the workspace launched and shows it. */
  readonly launch: () => void;
  /** ADR-312: enters or leaves Plan mode. */
  readonly plan: () => void;
  /** ADR-360: enters or leaves Design mode. */
  readonly design?: () => void;
  /** ADR-405: enters or leaves the flow's Mind map step. */
  readonly map?: () => void;
  /** Shows the Mind map step, entering it when needed; or a Plan mode view with a diagram chosen on it (ADR-405). */
  readonly start: (view?: import("./plan-tabs.js").PlanView, diagram?: { readonly kind: import("./plan-tabs.js").DiagramView; readonly name: string }) => void;
  /** The project's Preview lifecycle, where this app has one. */
  readonly preview?: { readonly client: DeliveryPreviewClientPort; readonly projectId: string } | undefined;
}) {

  /** Open or focus the supplied tab and reveal the contextual pane beside the conversation, leaving Code or Plan mode, without issuing project commands. */
  const reveal = (tab: WorkspaceTab): void => {
    showChat();
    openTab(tab);
    setCollapsed(false);
  };
  /** Reveal the work pane and enter workspace presentation without starting an agent. */
  const openWork = (): void => {
    reveal(WORK_HIERARCHY_TAB);
    launch();
  };
  return {
    openWork,

    /** MEM-110/111, ADR-401: View > Memory opens the optional project-memory inspector beside the Work view. */
    openMemory(): void {
      openWork();
      openTab(MEMORY_INSPECTOR_TAB);
    },

    /** Reveal the contextual pane and select the usage dashboard tab. */
    openUsage(): void {
      openWork();
      openTab(USAGE_DASHBOARD_TAB);
    },

    /** ADR-312: the plan opens in Plan mode on the full canvas; ADR-405: on its phases. */
    openPlan(): void {
      plan();
      launch();
    },

    /** ADR-405: the project's mind maps open in the flow's Mind map step on the full canvas, the conversation floating over it (ADR-406). */
    openMap(): void {
      map?.();
      launch();
    },

    /** ADR-360: the designs open in Design mode on the full canvas, the conversation floating over it (ADR-406). */
    openDesign(): void {
      design?.();
      launch();
    },

    /** ADR-405: a new project's starter opens the Mind map step; Map this code opens Plan mode on the phases (ADR-355). */
    startPlan(view?: import("./plan-tabs.js").PlanView, diagram?: { readonly kind: import("./plan-tabs.js").DiagramView; readonly name: string }): void {
      start(view, diagram);
      launch();
    },

    /** Let the service resolve the latest playtest even if an older game is still running. */
    openPreview(): void {
      reveal(DELIVERY_PREVIEW_TAB);
      if (preview === undefined) return;
      if (preview.client.latest) {
        void preview.client.latest(preview.projectId).catch(() => undefined);
        return;
      }
      void preview.client.observe(preview.projectId).then((observed) => {
        if (["absent", "stopped", "failed"].includes(observed.state)) void preview.client.start(preview.projectId).catch(() => undefined);
      }, () => undefined);
    },

    /** Validate a submitted Output coordinate before opening it; malformed coordinates leave the current tabs unchanged. */
    openOutputFile(path: string, agentAttemptId?: string, output?: SubmittedOutputReference): void {
      try {
        reveal(fileTab(path, agentAttemptId, output));
      } catch {}
    },
    // Work/memory factories key on the record alone, preserving existing tabs.
    /** Reveal a work or memory detail in the chat layout, retaining its existing record-based tab identity. */
    openDetailTab: reveal,

    /** Select the chat layout and create a fresh browser start tab in the visible workspace. */
    openNewBrowserTab(): void {
      showChat();
      openNewBrowser();
      setCollapsed(false);
      showWorkspace();
    },

    /** Admit the destination through the browser-tab factory before revealing it. */
    openBrowserLink(href: string): void {
      let tab: WorkspaceTab;
      try { tab = browserTab(href); } catch { return; }
      reveal(tab);
    },
  };
}
