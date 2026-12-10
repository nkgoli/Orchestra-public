/** Choose an earlier-message cursor from server-projected conversation or Project Chat history. */

import type { TeamConversationProjection } from "../core/chat-activity.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";

export interface ChatHistoryTarget {
  readonly channelId: string;
  /** Absent for a thread the cockpit carries empty (ADR-375): the newest page loads. */
  readonly before?: string;
}

/** Prefer the selected conversation’s earlier-page cursor, falling back to project-room history only when that room is available. */
export function chatHistoryTarget(
  conversation: TeamConversationProjection | undefined,
  canSendToProjectRoom: boolean,
  projection: Pick<ProjectCockpitProjection, "committedHistory" | "selectedChannelId">,
): ChatHistoryTarget | undefined {
  if (conversation?.history?.hasEarlier && conversation.history.before !== undefined) {
    return {
      channelId: conversation.conversationId,
      before: conversation.history.before,
    };
  }
  // ADR-375: a thread the cockpit carries without its messages (a closed Task's, or any while the project view is over its size)
  // loads its newest page when it is opened.
  if (conversation?.history?.hasEarlier && conversation.messages.length === 0) {
    return { channelId: conversation.conversationId };
  }
  if (
    canSendToProjectRoom
    && projection.committedHistory?.hasEarlier
    && projection.committedHistory.before !== undefined
  ) {
    return {
      channelId: projection.selectedChannelId,
      before: projection.committedHistory.before,
    };
  }
  return undefined;
}
