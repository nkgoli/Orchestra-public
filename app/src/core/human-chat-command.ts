/** Composer-side command metadata preserves explicitly selected agent identities; the service performs authorization and durable dispatch. */
import type { AgentMention, ProjectCockpitProjection } from '@orchestra/schemas/wire';
export type { AgentMention } from '@orchestra/schemas/wire';

/** Exact existing Task and version selected for a question or continuation. */
export interface HumanTaskReference { readonly workItemId: string; readonly expectedVersion: number; readonly sourceMessageId?: string }
/** A reply addresses only an existing Task; chat no longer authors standalone assignments or research runs. */
export interface HumanChatCommand { readonly kind: "question" | "followup"; readonly agentIds: readonly string[]; readonly description: string; readonly taskReference: HumanTaskReference }
/** Reply target retains the original agent, Task and message identity for follow-up routing. */
export interface HumanTaskReply { readonly agentId: string; readonly workItemId: string; readonly messageId: string; readonly title: string; readonly preview?: import("./chat-activity.js").ChatReplyPreview }
/** Selected mention tokens and optional command submitted alongside chat content. */
export interface HumanChatMetadata {
  readonly mentions?: readonly AgentMention[];
  readonly humanCommand?: HumanChatCommand;
  readonly journeyMode?: NonNullable<ProjectCockpitProjection["journeyMode"]>;
  readonly journeyKind?: NonNullable<ProjectCockpitProjection["journeyKind"]>;
  readonly agentInput?: import("@orchestra/schemas/wire").AgentInputIntent;
  /** ADR-360 step 2: the design in view in Design mode, for the Agent. */
  readonly design?: import("@orchestra/schemas/wire").MessageDesignFocus;
  /** ADR-498: the running app's page in the Preview and the element pointed at in it, for the Agent. */
  readonly preview?: import("@orchestra/schemas/wire").MessagePreviewFocus;
}

/** Preserve only intact selected tokens across a single text edit. */
export function editAgentMentions(before: string, after: string, mentions: readonly AgentMention[]): readonly AgentMention[] {
  if (!mentions.length) return mentions;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = before.length;
  let nextEnd = after.length;
  while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
  const delta = nextEnd - end;
  return mentions.flatMap((mention) => {
    const next = mention.end <= start ? mention : mention.start >= end
      ? { ...mention, start: mention.start + delta, end: mention.end + delta } : undefined;
    return next !== undefined && after.slice(next.start, next.end) === `@${next.label}` ? [next] : [];
  });
}
