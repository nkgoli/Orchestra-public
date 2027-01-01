/** ADR-391/393: the Agent's two persistent sessions share one identity; pure helpers keep their runtime identities and routing in one place. */

import type { ChannelMessage } from "./channel.js";

/** Only a committed opening build with a project type can skip the conversational forwarding turn. */
export function isOpeningBuild(message: ChannelMessage, messages: readonly ChannelMessage[]): boolean {
  return message.authorKind === "human" && message.journeyMode === "oneShot" && message.journeyKind !== undefined &&
    !message.humanCommand && !message.agentInput && !message.design && !message.preview && !message.mentions?.length &&
    messages.find(entry => entry.authorKind === "human")?.messageId === message.messageId;
}

/** The Agent's sessions: the human conversation and the project coordination. */
export type AgentSessionKind = "human" | "project";

/** The suffix that marks the human session's runtime identities: its Task binding, attempt, receipt and turn attempts. */
export const AGENT_HUMAN_SESSION_SUFFIX = ":human";

/** An identity as one session uses it: the human session's carries the suffix, coordination's does not. */
export function agentSessionIdentity(identity: string, sessionKind: AgentSessionKind | undefined): string {
  return sessionKind === "human" ? `${identity}${AGENT_HUMAN_SESSION_SUFFIX}` : identity;
}

/** Whether a runtime identity, such as an Agent attempt, belongs to the human session. */
export function isHumanSessionIdentity(identity: string): boolean {
  return identity.endsWith(AGENT_HUMAN_SESSION_SUFFIX);
}

/**
 * ADR-393: the session a durable wake-up belongs to. A failure keeps its turn's session; otherwise the attention's recorded
 * session (a human decision the coordinator acts on records "project"); otherwise a human message is the conversation's and
 * everything else is coordination's.
 */
export function wakeUpSessionKind(attention: {
  readonly sourceKind: string;
  readonly sessionKind?: AgentSessionKind;
  readonly managerTurnFailure?: { readonly sessionKind?: AgentSessionKind };
} | undefined): AgentSessionKind {
  return attention?.managerTurnFailure?.sessionKind ?? attention?.sessionKind ?? (attention?.sourceKind === "humanMessage" ? "human" : "project");
}
