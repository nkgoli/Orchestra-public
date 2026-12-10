/** Share navigation-rail width limits between pointer, keyboard and restored-layout paths. */
export const DEFAULT_WORKSPACE_RAIL_WIDTH = 224;
export const MIN_WORKSPACE_RAIL_WIDTH = 208;
export const MAX_WORKSPACE_RAIL_WIDTH = 520;
export const MIN_WORKSPACE_CONTENT_WIDTH = 420;
export const WORKSPACE_RAIL_WIDTH_STEP = 24;

/** Round the requested rail width within its configured limits and supplied maximum; non-finite requests use the default. */
export function clampWorkspaceRailWidth(
  value: number,
  maximum = MAX_WORKSPACE_RAIL_WIDTH,
): number {
  if (!Number.isFinite(value)) return DEFAULT_WORKSPACE_RAIL_WIDTH;
  const boundedMaximum = Math.max(
    MIN_WORKSPACE_RAIL_WIDTH,
    Math.min(MAX_WORKSPACE_RAIL_WIDTH, Math.round(maximum)),
  );
  return Math.min(
    boundedMaximum,
    Math.max(MIN_WORKSPACE_RAIL_WIDTH, Math.round(value)),
  );
}

/** Reserve the content minimum when measuring the rail limit, falling back to the configured maximum before layout is measurable. */
export function availableWorkspaceRailWidth(workspaceWidth: number): number {
  if (!Number.isFinite(workspaceWidth) || workspaceWidth <= 0) {
    return MAX_WORKSPACE_RAIL_WIDTH;
  }
  return clampWorkspaceRailWidth(
    workspaceWidth - MIN_WORKSPACE_CONTENT_WIDTH,
  );
}
