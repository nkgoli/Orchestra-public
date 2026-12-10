/** Keep open tabs and selection as project-scoped React state. Changing projects clears tabs; no durable Work or agent state is mutated. */
import { useEffect, useRef, useState } from "react";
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
