/** Public runtime contracts shared by provider settings, readiness and Task recovery. */
export type { ModelControls } from './model-controls.v1.js';
export type { ExecutionFailure } from './execution-failure.v1.js';

/** Validate bounded provider-announced controls and their default, returning a detached record. */
export function parseModelControls(value: unknown): import('./model-controls.v1.js').ModelControls;
/** Validate failure shape and effect-aware recovery constraints, returning a detached record. */
export function parseExecutionFailure(value: unknown): import('./execution-failure.v1.js').ExecutionFailure;
