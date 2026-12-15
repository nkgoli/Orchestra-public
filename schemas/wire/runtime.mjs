/** Validate model controls and execution failures without loading the full project projection. */
import modelControls from './model-controls.v1.validator.mjs';
import executionFailure from './execution-failure.v1.validator.mjs';

/** Retain only provider-announced controls; a default must belong to its announced choices. */
export function parseModelControls(value) {
  if (!modelControls(value) || (value.defaultReasoningEffort !== undefined &&
      !value.reasoningEfforts?.includes(value.defaultReasoningEffort))) throw new Error('MODEL_CONTROLS_INVALID');
  return structuredClone(value);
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
