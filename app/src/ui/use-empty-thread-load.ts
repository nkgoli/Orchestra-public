import { useEffect, useRef } from "react";

/**
 * ADR-375: a Task thread the cockpit carries without its messages (a closed Task's, or any thread while the project view is over its
 * size) loads its newest page once when it is opened. A failed load leaves the thread's own "Load earlier messages" to try again.
 * Loaded pages last only while the project stays open, so coming back to a project loads its open thread again.
 */
export function useEmptyThreadLoad(
  project: string,
  conversation: {
    readonly conversationId: string;
    readonly messages: readonly unknown[];
    readonly history?: { readonly hasEarlier: boolean };
  } | undefined,
  loadEarlierMessages: ((channelId: string, before?: string) => Promise<boolean>) | undefined,
): void {
  const emptyThreadId = conversation?.messages.length === 0 && conversation.history?.hasEarlier === true
    ? conversation.conversationId : undefined;
  const loaded = useRef<{ readonly project: string; readonly ids: Set<string> }>({ project, ids: new Set() });
  useEffect(() => {
    if (loaded.current.project !== project) loaded.current = { project, ids: new Set() };
    if (emptyThreadId === undefined || loadEarlierMessages === undefined || loaded.current.ids.has(emptyThreadId)) return;
    loaded.current.ids.add(emptyThreadId);
    void loadEarlierMessages(emptyThreadId);
  }, [project, emptyThreadId, loadEarlierMessages]);
}
