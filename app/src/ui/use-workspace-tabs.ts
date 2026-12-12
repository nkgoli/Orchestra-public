/** Keep open tabs and selection as project-scoped React state. Changing projects clears tabs; no durable Work or agent state is mutated. */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  closeWorkspaceTab,
  focusOrAppendTab,
  newBrowserTab,
  type WorkspaceTab,
} from "../core/workspace-tabs.js";

/** UI-159: bounded, project-scoped presentation state for the contextual pane. ADR-387: `retained` tabs hold unsaved edits. */
export function useWorkspaceTabs(projectId: string, retained?: (tab: WorkspaceTab) => boolean) {
  const [tabs, setTabs] = useState<readonly WorkspaceTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>();
  // A Task may reload twice as the closed-Task list catches up. Keep the link with its open tab.
  const returnFiles = useMemo(() => new Map<string, import("./WorkResult.js").TaskFileReturn>(), [projectId]);
  useEffect(() => {
    const tasks = new Set(tabs.flatMap(tab => tab.kind === "workItem" ? [tab.workItemId] : []));
    for (const id of returnFiles.keys()) if (!tasks.has(id)) returnFiles.delete(id);
  }, [tabs, returnFiles]);
  const newTabOrdinal = useRef(0);
  const keep = useRef(retained);
  keep.current = retained;

  useEffect(() => {
    setTabs([]);
    setActiveTabId(undefined);
  }, [projectId]);

  /** Focus an existing identity or append within the shared tab limit, then select the requested tab. */
  const open = (tab: WorkspaceTab): void => {

    setTabs((current) => focusOrAppendTab(current, tab, keep.current).tabs);
    setActiveTabId(tab.id);
  };

  return {
    tabs,
    activeTabId,
    evidenceNavigation: tabs.some(tab => tab.id === activeTabId && tab.kind === "workItem") ? { returnFiles } : {},
    activate: setActiveTabId,
    open,

    /** Allocate a distinct local start-page identity for each new browser tab. */
    openNewBrowser() {
      open(newBrowserTab(++newTabOrdinal.current));
    },

    /** Replace an existing tab coordinate, remove any duplicate destination and carry selection across the replacement. */
    replace(tabId: string, tab: WorkspaceTab) {

      setTabs((current) => current.some(({ id }) => id === tabId)
        ? current.flatMap((entry) => entry.id === tabId ? [tab] : entry.id === tab.id ? [] : [entry])
        : current);

      setActiveTabId((current) => current === tabId ? tab.id : current);
    },

    /** Remove one tab and use the shared neighboring-tab rule when the active tab closes. */
    close(tabId: string) {
      const next = closeWorkspaceTab(tabs, activeTabId, tabId);
      setTabs(next.tabs);
      setActiveTabId(next.activeTabId);
    },
  };
}
