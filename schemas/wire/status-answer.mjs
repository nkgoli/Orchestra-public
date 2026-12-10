/** ADR-379: the quick status the app shows for /btw and /status, written by the service from the project view. */

import wire from './status-answer.v1.validator.mjs';

/** Validate a quick status for the project asked about and return a detached copy. */
export function parseStatusAnswer(value, projectId) {
  if (!wire(value) || value.projectId !== projectId) throw new Error('STATUS_ANSWER_INVALID');
  return structuredClone(value);
}
