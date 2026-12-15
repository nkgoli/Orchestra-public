/** Shared names and parsing for optional cockpit detail projections. */

import { workFields, reviewFields } from './cockpit-sections.mjs';
import { validateCockpitProjection } from './cockpit-semantics.mjs';

/** Check a reconstructed snapshot before caching or displaying it. Start independent
 * imports together. Never use a partial validator if the caller aborts or a load fails. */
export async function parseCockpitSnapshot(value, signal) {
  const has = fields => value !== null && typeof value === 'object' && fields.some(key => key in value);
  signal?.throwIfAborted();
  const [base, work, review] = await Promise.all([
    import('./cockpit.v1.base.validator.mjs'),
    has(workFields) && import('./cockpit.v1.work.validator.mjs'),
    has(reviewFields) && import('./cockpit.v1.review.validator.mjs'),
  ]);
  signal?.throwIfAborted();
  // Recheck presence after loading so a newly added section cannot bypass validation.
  if (!base.default(value) || (has(workFields) && (!work || !work.default(value))) ||
      (has(reviewFields) && (!review || !review.default(value)))) throw new Error('COCKPIT_PROJECTION_INVALID');
  return validateCockpitProjection(value);
}

export const COCKPIT_DETAIL_VIEWS = ['memory', 'review', 'output'];
export const COCKPIT_HISTORY_VIEWS = ['workHistory', 'agentHistory'];
/** Reject unknown or duplicate detail views and return a sorted copy for stable request identities. */
export function parseCockpitViews(value, allowed = [...COCKPIT_DETAIL_VIEWS, ...COCKPIT_HISTORY_VIEWS]) {
  if (!Array.isArray(value) || value.length > allowed.length ||
      value.some(view => !allowed.includes(view)) || new Set(value).size !== value.length) throw new Error('COCKPIT_VIEWS_INVALID');
  return [...value].sort();
}

/** Only large, complete data sections may be elided. Scope, decisions, cursors and control fields always travel. */
export const COCKPIT_SECTIONS = Object.freeze([
  'committed', 'gitChanges', 'teamConversations', 'agentActivity', 'taskOutputSummaries',
  'workHierarchy', 'workspaceTeam', 'planningStudios', 'requirementReview', 'planReview',
]);
