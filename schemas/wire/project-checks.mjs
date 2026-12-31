/** ADR-344/P10CHECKS-01: the shared check list and check run wire parsers. The generated shape checks are the only DTOs; the client renders what the service authored. */

import projectChecks from './project-checks.v1.validator.mjs';
import projectCheckRun from './project-check-run.v1.validator.mjs';

/** Validate a project's check list view and return a detached copy. */
export function parseProjectChecks(value) {
  if (!projectChecks(value) || value.settings.commands.length > value.limits.commands || value.settings.commands[0]?.parallelWithPrevious) throw new Error('PROJECT_CHECKS_INVALID');
  const earlier = new Set();
  for (const { name, after, parallelWithPrevious, fileScope } of value.settings.commands) {
    if (fileScope?.inputs.length === 0 || earlier.has(name) || (after && (parallelWithPrevious || after.some(required => !earlier.has(required))))) {
      throw new Error('PROJECT_CHECKS_INVALID');
    }
    earlier.add(name);
  }
  return structuredClone(value);
}

/** Validate one result's check run, at most eight checks, for the result asked about. */
export function parseProjectCheckRun(value, candidateId) {
  if (!projectCheckRun(value) || value.checks.length > 8 || (candidateId !== undefined && value.candidateId !== candidateId)) {
    throw new Error('PROJECT_CHECK_RUN_INVALID');
  }
  return structuredClone(value);
}
