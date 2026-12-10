/**
 * ADR-312 Plan mode: the dock's own row. It switches the dock between the chat with the Agent and an agent's
 * live activity, beside the chat's view options, since Plan mode has no workspace bar. Plan mode stays open
 * while the view changes.
 */

import type { ComponentProps } from "react";
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";
import WorkspaceConversationControls from "./WorkspaceConversationControls.js";

/** The dock's switch, for the conversation it shows; choosing the view on show changes nothing. */
export default function PlanDockViews({ channel, lead, onSelect, options }: {
  readonly channel: ChannelSelection;
  /** The Agent, whose activity the switch shows. */
  readonly lead: string;
  readonly onSelect: (channel: ChannelSelection) => void;
  /** The chat's view options, shown while the chat does. */
  readonly options: ComponentProps<typeof WorkspaceConversationControls>;
}) {
  // An agent's page is its activity; a team room is neither view.
  const view = channel.kind === "agent" ? "activity" : channel.kind === "chatroom" ? undefined : "chat";
  const choose = (next: "chat" | "activity"): void => {
    if (next !== view) onSelect(next === "chat" ? { kind: "team" } : { kind: "agent", agentId: lead });
  };
  return (
    <div className="plan-dock__views">
      <div className="plan-dock__switch" role="group" aria-label="Chat view">
        <button type="button" aria-pressed={view === "chat"} title="The conversation with the Agent" onClick={() => choose("chat")}>
          Chat
        </button>
        <button type="button" aria-pressed={view === "activity"} title="Live activity: tool calls and output" onClick={() => choose("activity")}>
          Activity
        </button>
      </div>
      {view === "chat" && <WorkspaceConversationControls {...options} />}
    </div>
  );
}
