/**
 * ADR-479: the Lucide icons an HTML design places by name, as <svg data-icon="arrow-right">. The domain checks names against the
 * exact-pinned set's list (generated from lucide-static, see project-design-icon-names.ts); the drawings themselves are written by
 * the design view server when it serves a screen.
 */
import { PROJECT_DESIGN_ICON_NAMES } from "./project-design-icon-names.js";

export { PROJECT_DESIGN_ICON_NAMES, PROJECT_DESIGN_ICON_SET } from "./project-design-icon-names.js";

const ICON_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** How many icons the pinned set holds. */
export const PROJECT_DESIGN_ICON_COUNT = PROJECT_DESIGN_ICON_NAMES.size;

/** Whether a name is one of the pinned set's icons, in Lucide's kebab case. */
export function isProjectDesignIcon(name: string): boolean {
  return ICON_NAME.test(name) && PROJECT_DESIGN_ICON_NAMES.has(name);
}
