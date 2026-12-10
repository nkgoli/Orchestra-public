/** Shared names and parsing for optional cockpit detail projections. */

export const COCKPIT_DETAIL_VIEWS = ['memory', 'review', 'output'];
export const COCKPIT_HISTORY_VIEWS = ['workHistory', 'agentHistory'];
/** Reject unknown or duplicate detail views and return a sorted copy for stable request identities. */
export function parseCockpitViews(value, allowed = [...COCKPIT_DETAIL_VIEWS, ...COCKPIT_HISTORY_VIEWS]) {
  if (!Array.isArray(value) || value.length > allowed.length ||
      value.some(view => !allowed.includes(view)) || new Set(value).size !== value.length) throw new Error('COCKPIT_VIEWS_INVALID');
  return [...value].sort();
}
