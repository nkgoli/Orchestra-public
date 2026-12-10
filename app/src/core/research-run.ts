/** ADR-354/P10RESEARCH-01: what a research card may ask of its run. The service authors the card, the journal and which controls apply; the app renders them as plain text. */
import type {
  ResearchJournalEntryView, ResearchJournalPageView, ResearchRunCardView, ResearchRunControlReceiptView, ResearchRunDefaultsView,
} from "@orchestra/schemas/wire/research-run";

export type { ResearchJournalEntryView, ResearchJournalPageView, ResearchRunCardView, ResearchRunControlReceiptView, ResearchRunDefaultsView };

/** The human's controls on a run. */
export type ResearchRunAction = ResearchRunControlReceiptView["action"];

/** Higher limits the human may give when resuming a run paused at one. */
export interface ResearchRunLimits {
  readonly maxMinutes?: number;
  readonly maxAttempts?: number;
}

/** The journal and the controls of the open project's research runs. */
export interface ResearchRunControls {
  /** One page of the run's journal, oldest first, after the given step. */
  journal(workItemId: string, after?: number, signal?: AbortSignal): Promise<ResearchJournalPageView>;
  /** Pause, resume, finish or stop the run; a refusal rejects with its typed reason. */
  control(workItemId: string, action: ResearchRunAction, limits?: ResearchRunLimits): Promise<ResearchRunControlReceiptView>;
}
