/** ADR-458: reply freshness uses committed message order, never clocks or prose inference. */
import { createHash } from "node:crypto";
import type { ChannelMessage, ManagerReplyReconciliation } from "../../domain/index.js";

/** A new human input supersedes an older reply even when both have the same timestamp. */
export function latestHumanMessageId(messages: readonly ChannelMessage[]): string | undefined {
  return messages.findLast(message => message.authorKind === "human" && message.tombstone === undefined)?.messageId;
}

/** Only dialogue shown to the human is a reply boundary; subagent routing and progress stay outside it. */
export function latestConversationMessageId(messages: readonly ChannelMessage[], managerId: string): string | undefined {
  return messages.findLast(message => message.tombstone === undefined && message.managerReplyDraft === undefined &&
    message.publicProcessNote === undefined && (message.authorKind === "human" ||
      message.authorKind === "agent" && message.authorId === managerId && !message.managerConsultantResponses?.length))?.messageId;
}

/** One durable human-session delivery per completed result and observed human boundary. */
export function managerReplyReconciliationSourceId(projectId: string, reply: ManagerReplyReconciliation): string {
  return `reply-reconciliation:${createHash("sha256").update(JSON.stringify([
    projectId, reply.rootSourceMessageId, reply.resultMessageId, reply.afterHumanMessageId ?? null,
    reply.afterConversationMessageId ?? null,
  ])).digest("hex")}`;
}
