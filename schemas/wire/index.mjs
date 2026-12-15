/** Public wire parsers combine generated shape checks with handwritten semantic constraints. */

import cockpit from './cockpit.v1.validator.mjs';
import { validateCockpitProjection } from './cockpit-semantics.mjs';

export { parseModelControls, parseExecutionFailure } from './runtime.mjs';

/** Validate the frozen wire shape before checking cockpit relationships and returning a detached copy. */
export function parseCockpitProjection(value) {
  if (!cockpit(value)) throw new Error('COCKPIT_PROJECTION_INVALID');
  return validateCockpitProjection(value);
}

export { validateCanvasProjection, validateCanvasProjections, validateChatrooms, ACTIVE_AGENT_TASK_STATES, ACTIVE_AGENT_TASK_ATTENTION, AGENT_ACTIVITY_STATUSES, CLAIM_KINDS } from "./cockpit-semantics.mjs";
export { MCP_COMPONENTS, parseMcpComponentProviders, isMcpComponentProvider } from "./bundled-mcp.mjs";
export { CANVAS_VIEW_KINDS } from "./cockpit-semantics.mjs";
