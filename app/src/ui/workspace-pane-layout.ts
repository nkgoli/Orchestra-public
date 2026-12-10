/** Bound contextual-pane widths in CSS pixels while reserving room for the conversation; these measurements affect presentation only. */
export const DEFAULT_CANVAS_WIDTH = 372;
export const MIN_CANVAS_WIDTH = 300;
export const MAX_CANVAS_WIDTH = 1_600;
export const MIN_CONVERSATION_WIDTH = 420;
export const CANVAS_WIDTH_STEP = 24;

/** Round a requested width into the configured minimum and measured maximum, using the default for a non-finite request. */
export function clampCanvasWidth(
  value: number,
  maximum = MAX_CANVAS_WIDTH,
): number {
  if (!Number.isFinite(value)) return DEFAULT_CANVAS_WIDTH;
  const boundedMaximum = Math.max(
    MIN_CANVAS_WIDTH,
    Math.min(MAX_CANVAS_WIDTH, Math.round(maximum)),
  );
  return Math.min(
    boundedMaximum,
    Math.max(MIN_CANVAS_WIDTH, Math.round(value)),
  );
}

/** Measure space after the conversation minimum, retaining the configured canvas minimum in a narrow workspace. */
export function availableCanvasWidth(
  workspaceRight: number,
  conversationLeft: number,
): number {
  if (!Number.isFinite(workspaceRight) || !Number.isFinite(conversationLeft)) {
    return MAX_CANVAS_WIDTH;
  }
  return Math.max(
    MIN_CANVAS_WIDTH,
    Math.min(
      MAX_CANVAS_WIDTH,
      Math.round(workspaceRight - conversationLeft - MIN_CONVERSATION_WIDTH),
    ),
  );
}
