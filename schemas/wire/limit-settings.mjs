/** ADR-327/P10LIMITS-01: the shared limit settings wire parser. The generated shape check is the only DTO; the client renders what the service authored. */

import limitSettings from './limit-settings.v1.validator.mjs';

/** Validate the limit settings view and return a detached copy. */
export function parseLimitSettings(value) {
  if (!limitSettings(value)) throw new Error('LIMIT_SETTINGS_INVALID');
  return structuredClone(value);
}
