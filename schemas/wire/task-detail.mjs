/** ADR-375: one Task's complete Work view item, which the app loads when the human opens a Task the cockpit carries as a summary. */

import wire from './task-detail.v1.validator.mjs';

/** Validate one complete item of the Task asked for and return a detached copy. */
export function parseTaskDetail(value, workItemId) {
  if (!wire(value) || value.item.id !== workItemId || value.item.detail !== undefined) throw new Error('TASK_DETAIL_INVALID');
  return structuredClone(value);
}
