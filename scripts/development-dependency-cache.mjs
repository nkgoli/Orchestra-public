/** Select an optional shared build cache; this never changes runtime installation or integrity checks. */

import path from "node:path";

const CACHE_ENVIRONMENT_VARIABLE =
  "ORCHESTRA_DEVELOPMENT_DEPENDENCY_CACHE";

/**
 * Development builds may share immutable downloads across worktrees and app
 * reinstalls. Release/package builds leave the variable unset and retain their
 * existing repository-local behavior.
 */
export function developmentDependencyCache(namespace, fallback, environment = process.env) {
  const configured = environment[CACHE_ENVIRONMENT_VARIABLE]?.trim();
  if (!configured) return fallback;
  if (!path.isAbsolute(configured)) {
    throw new Error(`${CACHE_ENVIRONMENT_VARIABLE}_MUST_BE_ABSOLUTE`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(namespace)) {
    throw new Error("DEVELOPMENT_DEPENDENCY_CACHE_NAMESPACE_INVALID");
  }
  return path.join(path.resolve(configured), namespace);
}

export { CACHE_ENVIRONMENT_VARIABLE };
