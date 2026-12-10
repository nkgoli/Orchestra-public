/** Composes channel reads and appends into a bounded optimistic-concurrency retry with stable message identity. */
import {
  CollaborationServiceError,
  type CollaborationAuthority,
  type CollaborationService,
} from "../../application/index.js";
import { ChannelInvariantError } from "../../domain/index.js";
import type {
  ChannelConsultantUpdate,
  ChannelManagerConsultantResponse,
  ChannelManagerQuestion,
  ChannelManagerStatusAnswer,
  ChannelPublicProcessNote,
  ManagerReplyReconciliation,
  WorkItemChannel,
} from "../../domain/index.js";

const MAX_CHANNEL_APPEND_ATTEMPTS = 4;

/**
 * Appends one semantic message while tolerating another agent winning the channel
 * version race between our read and append. The stable idempotency key and body
 * check make a lost acknowledgement safe: a committed message is observed rather
 * than emitted twice.
 */
export async function postChannelMessageWithRetry(
  collaboration: Pick<CollaborationService, "postChannel" | "readChannel">,
  input: {
    readonly channelId: string;
    readonly content: string;
    readonly humanDecisionRef?: string;
    readonly replyToMessageId?: string;
    readonly consultantUpdate?: ChannelConsultantUpdate;
    readonly managerConsultantResponses?: readonly ChannelManagerConsultantResponse[];
    readonly managerStatusAnswer?: ChannelManagerStatusAnswer;
    readonly publicProcessNote?: ChannelPublicProcessNote;
    readonly managerQuestion?: ChannelManagerQuestion;
    readonly managerReplyDraft?: ManagerReplyReconciliation;
    /** Recheck publication context against every freshly read CAS snapshot. */
    readonly validateCurrent?: (channel: WorkItemChannel) => void;
    readonly idempotencyKey: string;
    readonly missingChannelCode: string;
  },
  authority: CollaborationAuthority,
): Promise<string> {
  const expectedMessageId = channelMessageIdForIdempotencyKey(
    input.idempotencyKey,
  );
  for (
    let attempt = 1;
    attempt <= MAX_CHANNEL_APPEND_ATTEMPTS;
    attempt += 1
  ) {
    const channel = await collaboration.readChannel(
      input.channelId,
      authority,
    );
    if (channel === undefined) {
      throw new Error(input.missingChannelCode);
    }
    const existing = channel.messages.find(
      ({ messageId }) => messageId === expectedMessageId,
    );
    if (existing !== undefined) {
      if (
        existing.body !== input.content ||
        existing.humanDecisionRef !== input.humanDecisionRef ||
        existing.replyToMessageId !== input.replyToMessageId ||
        (input.consultantUpdate !== undefined &&
          JSON.stringify(existing.consultantUpdate) !==
            JSON.stringify(input.consultantUpdate)) ||
        (input.managerConsultantResponses !== undefined &&
          JSON.stringify(existing.managerConsultantResponses) !==
            JSON.stringify(input.managerConsultantResponses)) ||
        JSON.stringify(existing.managerStatusAnswer) !==
          JSON.stringify(input.managerStatusAnswer) ||
        JSON.stringify(existing.publicProcessNote) !==
          JSON.stringify(input.publicProcessNote) ||
        JSON.stringify(existing.managerQuestion) !==
          JSON.stringify(input.managerQuestion) ||
        (input.managerReplyDraft !== undefined &&
          (existing.managerReplyDraft?.rootSourceMessageId !== input.managerReplyDraft.rootSourceMessageId ||
            existing.managerReplyDraft.resultMessageId !== input.managerReplyDraft.resultMessageId ||
            existing.managerReplyDraft.afterHumanMessageId !== input.managerReplyDraft.afterHumanMessageId ||
            existing.managerReplyDraft.afterConversationMessageId !== input.managerReplyDraft.afterConversationMessageId))
      ) {
        throw new Error("CHANNEL_APPEND_IDEMPOTENCY_CONFLICT");
      }
      return existing.messageId;
    }
    input.validateCurrent?.(channel);
    try {
      const committed = await collaboration.postChannel(
        {
          channelId: input.channelId,
          expectedVersion: channel.version,
          content: input.content,
          ...(input.humanDecisionRef === undefined ? {} : { humanDecisionRef: input.humanDecisionRef }),
          ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
          ...(input.consultantUpdate === undefined
            ? {}
            : { consultantUpdate: input.consultantUpdate }),
          ...(input.managerConsultantResponses === undefined
            ? {}
            : {
                managerConsultantResponses:
                  input.managerConsultantResponses,
              }),
          ...(input.publicProcessNote === undefined
            ? {}
            : { publicProcessNote: input.publicProcessNote }),
          ...(input.managerStatusAnswer === undefined
            ? {}
            : { managerStatusAnswer: input.managerStatusAnswer }),
          ...(input.managerQuestion === undefined
            ? {}
            : { managerQuestion: input.managerQuestion }),
          ...(input.managerReplyDraft === undefined
            ? {}
            : { managerReplyDraft: input.managerReplyDraft }),
          idempotencyKey: input.idempotencyKey,
        },
        authority,
      );
      const message = committed.messages.find(
        ({ messageId }) => messageId === expectedMessageId,
      );
      if (message === undefined) {
        throw new Error("CHANNEL_APPEND_COMMIT_NOT_OBSERVED");
      }
      return message.messageId;
    } catch (error) {
      if (
        attempt === MAX_CHANNEL_APPEND_ATTEMPTS ||
        !isChannelVersionConflict(error)
      ) {
        throw error;
      }
    }
  }
  throw new Error("CHANNEL_APPEND_RETRY_EXHAUSTED");
}

/** Mirrors CollaborationService's stable message identity without persisting
 * or comparing user-visible prose. */
export function channelMessageIdForIdempotencyKey(
  idempotencyKey: string,
): string {
  return createHash("sha256")
    .update(`channel-message:${idempotencyKey}`)
    .digest("hex");
}

/** Retry only the aggregate/service version-race signals; all other failures retain their original cause. */
export function isChannelVersionConflict(error: unknown): boolean {
  return (
    (error instanceof ChannelInvariantError &&
      error.message === "version mismatch") ||
    (error instanceof CollaborationServiceError &&
      error.message === "versionConflict")
  );
}
import { createHash } from "node:crypto";
