/**
 * ADR-323 composition: the human's answer to one of the Agent's questions. The answer is the
 * human's own message replying to the question, so it wakes the Agent like any message from the
 * human, and a restart before the wake recovers it the same way. A question takes one answer from
 * the flyout: the answer's message identity comes from the question, so a retried click finishes
 * the same answer and a different second answer is refused. Traces carry stable codes only
 * (DIAGNOSTICS.md).
 */
import type { ChannelMessage, RegisteredProject } from "../../domain/index.js";
import { channelMessageIdForIdempotencyKey } from "./channel-append.js";

/** A picked choice with an optional note, a written answer, a skip, or (ADR-337, service only) the human's default after their wait. */
export type AgentQuestionAnswer =
  | { readonly kind: "choice"; readonly choice: string; readonly note?: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "skip" }
  | { readonly kind: "default"; readonly minutes: number };

/** A written answer or note, like a chat message the human types. */
export const MAX_AGENT_QUESTION_ANSWER_CHARS = 2_000;

export interface AgentQuestionAnswerDependencies {
  /** The project conversation's messages as the human reads them. */
  readonly messages: (project: RegisteredProject) => Promise<readonly ChannelMessage[]>;
  /** Posts the human's answer idempotently as a reply to the question and returns its message id. */
  readonly post: (project: RegisteredProject, idempotencyKey: string, content: string, replyToMessageId: string) => Promise<string>;
  /** Records durable attention for the answer; true while it is still pending. */
  readonly attention: (project: RegisteredProject, messageId: string) => Promise<boolean>;
  /** Wakes the Agent for a pending answer. */
  readonly wake: (project: RegisteredProject, messageId: string, content: string) => void;
  readonly trace?: (event: AgentQuestionTrace) => void;
}

/** One answer step as operational evidence. */
export interface AgentQuestionTrace {
  readonly code: "AGENT_QUESTION_ANSWERED" | "AGENT_QUESTION_REFUSED" | "AGENT_QUESTION_MESSAGE_FAILED";
  readonly severity: "info" | "warning" | "error";
  readonly outcome: "succeeded" | "refused" | "failed";
  readonly projectId: string;
  readonly stage: `agentQuestion:${AgentQuestionAnswer["kind"]}`;
  readonly operationId: string;
  readonly reasonCode?: string;
}

export interface AgentQuestionAnswers {
  answer(project: RegisteredProject, input: { readonly questionId: string; readonly answer: AgentQuestionAnswer;
    readonly idempotencyKey: string }): Promise<{ readonly messageId: string }>;
}

/** A typed refusal the route returns as its error envelope. */
function refusal(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Bounded text the human wrote, or undefined when blank. */
function written(value: string | undefined): string | undefined {
  const text = value?.trim() ?? "";
  if (text.length > MAX_AGENT_QUESTION_ANSWER_CHARS || text.includes("\0")) throw refusal("AGENT_QUESTION_ANSWER_INVALID", 400);
  return text === "" ? undefined : text;
}

/** The answer as the human's message: a picked choice and its note, what they wrote, or that they skipped it. */
function answerContent(question: ChannelMessage, answer: AgentQuestionAnswer): string {
  if (answer.kind === "skip") return "Skipped this question.";
  if (answer.kind === "default") return `No answer in ${answer.minutes === 1 ? "1 minute" : `${answer.minutes} minutes`}. Continue on your own judgement.`;
  if (answer.kind === "text") {
    const text = written(answer.text);
    if (text === undefined) throw refusal("AGENT_QUESTION_ANSWER_INVALID", 400);
    return text;
  }
  if (!question.managerQuestion?.choices?.includes(answer.choice)) throw refusal("AGENT_QUESTION_ANSWER_INVALID", 400);
  const note = written(answer.note);
  return note === undefined ? answer.choice : `${answer.choice}\n\n${note}`;
}

/** Builds the human's answers to the Agent's questions over the conversation and durable attention. */
export function createAgentQuestionAnswers(dependencies: AgentQuestionAnswerDependencies): AgentQuestionAnswers {
  const trace = (event: AgentQuestionTrace): void => {
    try { dependencies.trace?.(event); } catch { /* A trace never changes an answer's outcome. */ }
  };
  return {
    async answer(project, input) {
      const coordinates = { projectId: project.id, stage: `agentQuestion:${input.answer.kind}` as const, operationId: input.idempotencyKey };
      const refuse = (code: string, statusCode: number): Error => {
        trace({ code: "AGENT_QUESTION_REFUSED", severity: "warning", outcome: "refused", ...coordinates, reasonCode: code });
        return refusal(code, statusCode);
      };
      const messages = await dependencies.messages(project);
      const question = messages.find((message) => message.managerQuestion?.questionId === input.questionId && message.authorKind === "agent" &&
        message.authorId === project.team.manager?.id && message.tombstone === undefined);
      if (question === undefined) throw refuse("AGENT_QUESTION_NOT_FOUND", 404);
      let content: string;
      try { content = answerContent(question, input.answer); }
      catch (error) { throw refuse(error instanceof Error ? error.message : "AGENT_QUESTION_ANSWER_INVALID", 400); }
      // One answer from the flyout per question: its identity comes from the question.
      const key = `agent-question-answer:${input.questionId}`;
      const own = channelMessageIdForIdempotencyKey(key);
      // A reply in the conversation already answered it.
      if (messages.some((message) => message.authorKind === "human" && message.tombstone === undefined &&
        message.replyToMessageId === question.messageId && message.messageId !== own)) throw refuse("AGENT_QUESTION_ALREADY_ANSWERED", 409);
      let messageId: string;
      try { messageId = await dependencies.post(project, key, content, question.messageId); }
      catch (error) {
        // A different answer already took the question's one answer.
        if (error instanceof Error && error.message === "CHANNEL_APPEND_IDEMPOTENCY_CONFLICT") throw refuse("AGENT_QUESTION_ALREADY_ANSWERED", 409);
        trace({ code: "AGENT_QUESTION_MESSAGE_FAILED", severity: "error", outcome: "failed", ...coordinates, reasonCode: "AGENT_QUESTION_POST_FAILED" });
        throw error;
      }
      // The answer is the human's message: it wakes the Agent once.
      try {
        if (await dependencies.attention(project, messageId)) dependencies.wake(project, messageId, content);
      } catch (error) {
        trace({ code: "AGENT_QUESTION_MESSAGE_FAILED", severity: "error", outcome: "failed", ...coordinates,
          reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "AGENT_QUESTION_WAKE_FAILED" });
        throw error;
      }
      trace({ code: "AGENT_QUESTION_ANSWERED", severity: "info", outcome: "succeeded", ...coordinates });
      return { messageId };
    },
  };
}
