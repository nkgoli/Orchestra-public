/** Public wire parsers combine generated shape checks with handwritten semantic constraints. */

import cockpit from './cockpit.v1.validator.mjs';
import modelControls from './model-controls.v1.validator.mjs';
import executionFailure from './execution-failure.v1.validator.mjs';
import { validateCockpitProjection } from './cockpit-semantics.mjs';

/** Retain only provider-announced controls; a default must belong to its announced choices. */
export function parseModelControls(value) {
  if (!modelControls(value) || (value.defaultReasoningEffort !== undefined &&
      !value.reasoningEfforts?.includes(value.defaultReasoningEffort))) throw new Error('MODEL_CONTROLS_INVALID');
  return structuredClone(value);
}

/** Validate the frozen wire shape before checking cockpit relationships and returning a detached copy. */
export function parseCockpitProjection(value) {
  if (!cockpit(value)) throw new Error('COCKPIT_PROJECTION_INVALID');
  return validateCockpitProjection(value);
}

/** Reject recovery instructions inconsistent with the recorded effect, stage, or retry budget; return a detached failure record. */
export function parseExecutionFailure(value) {
  if (!executionFailure(value)) throw new Error('EXECUTION_FAILURE_INVALID');
  if (value.effect === 'uncertain' && !['none', 'reconcile'].includes(value.recovery) ||
      value.recovery === 'retryTransport' && value.effect !== 'notStarted' ||
      value.recovery === 'continueReporting' && (value.stage !== 'reporting' || value.effect !== 'completed') ||
      value.budget !== undefined && value.budget.attemptsUsed > value.budget.maximumAttempts) throw new Error('EXECUTION_FAILURE_INVALID');
  return structuredClone(value);
}


export { validateCanvasProjection, validateCanvasProjections, validateChatrooms, ACTIVE_AGENT_TASK_STATES, ACTIVE_AGENT_TASK_ATTENTION, AGENT_ACTIVITY_STATUSES, CLAIM_KINDS } from "./cockpit-semantics.mjs";
export { MCP_COMPONENTS, parseMcpComponentProviders, isMcpComponentProvider } from "./bundled-mcp.mjs";
export { CANVAS_VIEW_KINDS } from "./cockpit-semantics.mjs";
