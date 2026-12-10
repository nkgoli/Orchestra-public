/** ADR-477: the small opening conversation shown while the full chat module loads. */
import type { ComponentProps } from "react";
import { ProjectOpeningChat } from "./ProjectOpeningShell.js";
import { workspaceAgentForMessage, type workspaceChannelView } from "./factory-chat-projection.js";
import type { WorkspaceAgent } from "./FactoryWorkspaceShared.js";

/** Filter the small opening conversation only while the full chat module is loading. */
export function OpeningWorkspaceChat({ conversation, manager, consultants, ...controls }: Pick<ComponentProps<typeof ProjectOpeningChat>,
  "draftSource" | "onSend" | "onResume" | "resuming" | "outgoing"> & {
  readonly conversation: ReturnType<typeof workspaceChannelView>;
  readonly manager: WorkspaceAgent | undefined;
  readonly consultants: readonly WorkspaceAgent[];
}) {
  const messages = controls.draftSource === undefined ? undefined : conversation.entries.filter(entry =>
    entry.kind === "message" && !conversation.cardOnlyMessageIds.has(entry.messageId) &&
    (entry.author.kind === "human" || workspaceAgentForMessage(entry, manager, consultants)?.id === manager?.id));
  return <ProjectOpeningChat {...controls} messages={messages} />;
}
