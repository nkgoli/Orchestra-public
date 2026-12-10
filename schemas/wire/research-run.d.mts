/** ADR-354/P10RESEARCH-01: the shared research run wire contracts. */
export type { ResearchJournalPageView, ResearchJournalEntryView, ResearchRunControlReceiptView } from './research-run.v1.js';
export type { ResearchRunCardView, ResearchRunDefaultsView, ResearchSpecificationProjection, ResearchMethod } from './cockpit.v1.js';
import type { ResearchJournalPageView, ResearchRunControlReceiptView } from './research-run.v1.js';
import type { ResearchRunCardView } from './cockpit.v1.js';
/** Validate a research card: used never beyond what the limit allows to count, and controls that match its status. */
export function parseResearchRunCard(value: unknown): ResearchRunCardView;
/** Validate a journal page for the Task asked about: entries in step order, the cursor past the last one. */
export function parseResearchJournalPage(value: unknown, workItemId?: string): ResearchJournalPageView;
/** Validate the receipt of the human's control for the Task asked about. */
export function parseResearchRunControlReceipt(value: unknown, workItemId?: string,
  action?: ResearchRunControlReceiptView["action"]): ResearchRunControlReceiptView;
