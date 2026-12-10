/** Client chat types and shared wire re-exports: committed history, provisional display entries and explicit human commands. */
import type { ChatHistoryWindow,CommittedChatEntry,SpeechActKind } from '@orchestra/schemas/wire';
export type { AgentAttributionProjection,ApprovalEntry,ApprovalRisk,ChatAttachmentReference,ChatHistoryWindow,ChatReplyPreview,CommittedChatEntry,ErrorEntry,FinalEntry,MessageEntry,ObservedActivityDetail,ObservedActivityStage,ObservedCommandCategory,ProvisionalActivity,SpeechActEntry,SpeechActKind,StateTransitionEntry,TaskUpdateProjection,TeamConversationProjection,ToolCallProjection,ToolGroupEntry,UntrustedProvenance } from '@orchestra/schemas/wire';

/** A bounded committed history page with its pagination window and optional Git change references. */
export interface ChatHistoryPage {
  readonly controls?: import("@orchestra/schemas/wire").OpeningChatControls;
  readonly gitChanges?: readonly import("./project-git-changes.js").GitChangeReference[];
  readonly gitChangesTruncated?: boolean;
  readonly messages: readonly CommittedChatEntry[];
  readonly history: ChatHistoryWindow;
}

export type ApprovalDecision = "approve" | "deny" | "requestChanges";

export type PromotionKind =
  | SpeechActKind
  | "memoryProposal"
  | "progress"
  | "blocker"
  | "split"
  | "followUp"
  | "reviewRequest"
  | "proposedResolution";

/** Identify the exact source event and message for an explicit promotion. */
export interface PromoteCommand {
  readonly sourceEventId: string;
  readonly sourceMessageId: string;
  readonly kind: PromotionKind;
}

/** Bind a human decision to the reviewed approval version and action hash. */
export interface ApprovalDecisionCommand {
  readonly approvalId: string;
  readonly expectedVersion: number;
  readonly decision: ApprovalDecision;
  readonly actionHash: string;
}
