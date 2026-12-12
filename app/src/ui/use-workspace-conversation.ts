import { useMemo } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ProvisionalActivity, TeamConversationProjection } from "../core/chat-activity.js";
import type { WorkspaceAgent, ChannelSelection } from "./FactoryWorkspaceShared.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { workspaceChatTarget, workspaceChannelView } from "./factory-chat-projection.js";
import { chatHistoryTarget } from "./chat-history-target.js";
import { useEmptyThreadLoad } from "./use-empty-thread-load.js";
import { chatScrollKey } from "./chat-scroll-position.js";

/** Resolve history, scroll restoration and the visible chat against one selected conversation. */
export function useWorkspaceConversation(projection: ProjectCockpitProjection, activeChannel: ChannelSelection,
  manager: WorkspaceAgent | undefined, consultants: readonly WorkspaceAgent[], showProvisional: boolean,
  selectedWorkItemConversation: TeamConversationProjection | undefined, loadEarlier: ProjectCockpitCommands["loadEarlierMessages"]) {
  const project = projection.loadedProjectId;
  const { selectedAgent, canSend, usesProjectRoom } = workspaceChatTarget(activeChannel, manager, consultants);
  const conversation = useMemo(
    () => workspaceChannelView(activeChannel, projection, manager, consultants, showProvisional),
    [activeChannel, projection, manager, consultants, showProvisional],
  );
  const { entries: visibleEntries, cardOnlyMessageIds } = conversation;
  const visibleProvisional: readonly ProvisionalActivity[] = canSend
    ? projection.provisional.filter(
        (entry) => entry.channelId === projection.selectedChannelId,
      )
    : [];
  const channelTitle =
    selectedWorkItemConversation !== undefined
      ? `Task thread · ${selectedWorkItemConversation.workItemKey ?? selectedWorkItemConversation.workItemId}`
      : (activeChannel.kind === "agent" || activeChannel.kind === "pair") && selectedAgent !== undefined
      ? selectedAgent.name
      : "Project Chat";
  const historyTarget = chatHistoryTarget(selectedWorkItemConversation, usesProjectRoom, projection);
  useEmptyThreadLoad(project, selectedWorkItemConversation, loadEarlier);
  const chatPositionKey = chatScrollKey(project, projection.scope.authorizationGeneration,
    activeChannel.kind === "pair" ? `pair:${activeChannel.consultantId}` :
      activeChannel.kind === "workItemThread" ? `thread:${selectedWorkItemConversation?.conversationId ?? activeChannel.route}` :
        `project:${projection.selectedChannelId}`, showProvisional);
  return { selectedAgent, canSend, conversation, visibleEntries, cardOnlyMessageIds, visibleProvisional, channelTitle, historyTarget, chatPositionKey };
}
