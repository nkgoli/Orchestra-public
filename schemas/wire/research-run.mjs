/** ADR-354/P10RESEARCH-01: the shared research run wire parsers. The generated shape check is the only DTO; the client renders what the service authored. */

import wire from './research-run.v1.validator.mjs';

/** Validate one value of the named kind and return a detached copy. */
function parse(kind, value, code) {
  if (!wire({ kind, value })) throw new Error(code);
  return structuredClone(value);
}

/** Validate a research card: used never beyond what the limit allows to count, and controls that match its status. */
export function parseResearchRunCard(value) {
  const card = parse('ResearchRunCard', value, 'RESEARCH_RUN_CARD_INVALID');
  const settled = ['submitted', 'done', 'stopped'].includes(card.status);
  if ((card.pauseReason !== undefined) !== (card.status === 'paused') ||
    (settled && Object.values(card.controls).some(Boolean)) ||
    (card.controls.pause && card.status !== 'running' && card.status !== 'starting') ||
    (card.controls.resume && card.status !== 'paused')) throw new Error('RESEARCH_RUN_CARD_INVALID');
  return card;
}

/** Validate a journal page for the Task asked about: entries in step order, the cursor past the last one. */
export function parseResearchJournalPage(value, workItemId) {
  const page = parse('ResearchJournalPage', value, 'RESEARCH_JOURNAL_PAGE_INVALID');
  const steps = page.entries.map(({ step }) => step);
  if ((workItemId !== undefined && page.workItemId !== workItemId) || steps.some((step, index) => index > 0 && step <= steps[index - 1]) ||
    steps.some((step) => step > page.runVersion) || page.entries.length > 100 ||
    (page.nextAfter !== undefined && (steps.length === 0 || page.nextAfter !== steps.at(-1)))) throw new Error('RESEARCH_JOURNAL_PAGE_INVALID');
  return page;
}

/** Validate the receipt of the human's control for the Task asked about. */
export function parseResearchRunControlReceipt(value, workItemId, action) {
  const receipt = parse('ResearchRunControlReceipt', value, 'RESEARCH_RUN_CONTROL_RECEIPT_INVALID');
  if ((workItemId !== undefined && receipt.workItemId !== workItemId) || (action !== undefined && receipt.action !== action)) {
    throw new Error('RESEARCH_RUN_CONTROL_RECEIPT_INVALID');
  }
  return receipt;
}
