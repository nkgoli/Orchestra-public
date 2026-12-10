/** Coordinate work-item chat navigation using service-supplied routes. Local selection is restorable presentation state, not a new Work/channel binding. */
import { useEffect, useState } from "react";
import type { TeamConversationProjection } from "../core/chat-activity.js";
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";

/** Projected conversations and explicit pane, channel and route navigation callbacks. */
interface WorkCorrespondenceInput {
  readonly conversations: readonly TeamConversationProjection[];
  readonly activeChannel: ChannelSelection;
  readonly setActiveChannel: (channel: ChannelSelection) => void;
  readonly activateWorkPane: () => void;
  readonly openRoute: (route: string) => void;
}

/** ADR-023 §7: Tier B route coordinates; no client-side Work/channel join or route build. */
export function useWorkCorrespondence({
  conversations,
  activeChannel,
  setActiveChannel,
  activateWorkPane,
  openRoute,
}: WorkCorrespondenceInput) {
  const [activeWorkItemRoute, setActiveWorkItemRoute] = useState<string>();
  const selectedConversation = activeChannel.kind === "workItemThread"
    ? conversations.find(({ threadRoute }) => threadRoute === activeChannel.route)
    : undefined;

  useEffect(() => {
    if (activeChannel.kind === "workItemThread" && selectedConversation === undefined) {
      setActiveChannel({ kind: "team" });
      setActiveWorkItemRoute(undefined);
    }
  }, [activeChannel.kind, selectedConversation, setActiveChannel]);

  useEffect(() => {

    /** Resolve browser history against current projected routes, clearing a thread selection when it no longer resolves. */
    const restore = (): void => {
      const route = window.location.pathname;
      const thread = conversations.find(({ threadRoute }) => threadRoute === route);
      if (thread !== undefined) {
        setActiveChannel({ kind: "workItemThread", route: thread.threadRoute });
        setActiveWorkItemRoute(thread.workItemRoute);
        activateWorkPane();
        return;
      }
      const workItem = conversations.find(({ workItemRoute }) => workItemRoute === route);
      setActiveWorkItemRoute(workItem?.workItemRoute);
      if (workItem !== undefined) {
        activateWorkPane();
      } else if (activeChannel.kind === "workItemThread") {
        setActiveChannel({ kind: "team" });
      }
    };
    window.addEventListener("popstate", restore);

    return () => window.removeEventListener("popstate", restore);
  }, [activeChannel.kind, activateWorkPane, conversations, setActiveChannel]);

  /** Open a known thread with its linked work pane, or pass an unresolved route to the caller without fabricating a binding. */
  const openThread = (threadRoute: string): void => {
    const conversation = conversations.find(
      ({ threadRoute: candidate }) => candidate === threadRoute,
    );
    if (conversation === undefined) {
      openRoute(threadRoute);
      return;
    }
    openRoute(conversation.threadRoute);
    setActiveChannel({ kind: "workItemThread", route: conversation.threadRoute });
    setActiveWorkItemRoute(conversation.workItemRoute);
    activateWorkPane();
  };

  return {
    activeWorkItemRoute,
    selectedConversation,
    openThread,

    /** Clear only the remembered work-item route, leaving durable conversation state untouched. */
    clear() {
      setActiveWorkItemRoute(undefined);
    },
  };
}
