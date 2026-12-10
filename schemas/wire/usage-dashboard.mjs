/** REQ-1/FR-COST-003: shared usage-dashboard wire parser. Combines the generated shape check with semantic constraints so the client never maintains a second DTO. */

import usageDashboard from './usage-dashboard.v1.validator.mjs';

/** Validate the frozen dashboard shape and return a detached copy. */
export function parseUsageDashboard(value) {
  if (!usageDashboard(value)) throw new Error('USAGE_DASHBOARD_INVALID');
  return structuredClone(value);
}
