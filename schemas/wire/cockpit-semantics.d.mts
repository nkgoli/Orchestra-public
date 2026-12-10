/** Types for handwritten cockpit validation; shape validation is composed at the public wire parser. */

import type { ProjectCockpitProjection, ChatHistoryWindow, ChatAttachmentReference } from './cockpit.v1.js';
/** Check semantic relationships and bounded fields, returning a detached projection. */
export function validateCockpitProjection(value: unknown): ProjectCockpitProjection;
/** Require a cursor exactly when earlier history is available and select the pagination fields. */
export function validateChatHistoryWindow(value: unknown, code: string): ChatHistoryWindow;
/** Check committed-entry variants, attribution, and Task-update metadata in place. */
export function validateCommittedEntry(value: unknown): void;
/** Require an array within the maximum length; entries are checked separately. */
export function boundedArray(value: unknown, max: number): unknown[];
/** Require nonempty NUL-free text within the character limit. */
export function boundedString(value: unknown, max: number, code: string): string;
/** Require a non-null, non-array object without selecting its fields. */
export function object(value: unknown, code: string): Record<string, unknown>;
/** Require a bounded wire identifier using the shared identifier alphabet. */
export function identifier(value: unknown): string;
/** Require a positive safe integer or throw the supplied stable error code. */
export function positiveInteger(value: unknown, code: string): number;
/** Reject duplicate or invalid event IDs within the supplied collection. */
export function uniqueEventIds(value: unknown[]): void;
/** Select bounded attachment metadata; this does not read or verify the attached content. */
export function validateAttachmentReference(value: unknown): ChatAttachmentReference;
export { validateCanvasProjection, validateCanvasProjections, validateChatrooms, ACTIVE_AGENT_TASK_STATES, ACTIVE_AGENT_TASK_ATTENTION, AGENT_ACTIVITY_STATUSES, CLAIM_KINDS, CANVAS_VIEW_KINDS } from './index.mjs';
