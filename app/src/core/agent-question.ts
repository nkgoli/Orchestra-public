/** ADR-323: one of the Agent's questions and the human's answer to it; the service decides what the answer changes. */
export type { AgentQuestionProjection as AgentQuestion } from "@orchestra/schemas/wire";
/** ADR-337: when a request waiting on the human goes ahead by default. */
export type { HumanWaitDefault } from "@orchestra/schemas/wire";

/** A picked choice with an optional note, a written answer, or a skip. */
export type AgentQuestionAnswer =
  | { readonly kind: "choice"; readonly choice: string; readonly note?: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "skip" };

/** The human's answer to one question. */
export interface AgentQuestionReply {
  readonly questionId: string;
  readonly answer: AgentQuestionAnswer;
}
