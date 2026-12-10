/** Highlight supplied mention spans only while their displayed labels still match the underlying text. */

import { Fragment } from "react";
import type { AgentMention } from "../core/human-chat-command.js";

/** Render text around the supplied ordered mention spans, ignoring entries whose token text no longer matches. */
export function AgentMentionText({ text, mentions }: { readonly text: string; readonly mentions: readonly AgentMention[] }) {
  let cursor = 0;
  const parts = mentions.filter((mention) => text.slice(mention.start, mention.end) === `@${mention.label}`).map((mention) => {
    const before = text.slice(cursor, mention.start); cursor = mention.end;
    return <Fragment key={`${mention.start}:${mention.agentId}`}>{before}<mark className="agent-mention" data-agent-id={mention.agentId}>{text.slice(mention.start, mention.end)}</mark></Fragment>;
  });
  return <>{parts}{text.slice(cursor)}</>;
}
