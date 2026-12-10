/** ADR-379: the quick status the app shows for /btw and /status. */
export type { StatusAnswerView, StatusAnswerSection, StatusAnswerItem } from './status-answer.v1.js';
import type { StatusAnswerView } from './status-answer.v1.js';
/** Validate a quick status for the project asked about and return a detached copy. */
export function parseStatusAnswer(value: unknown, projectId: string): StatusAnswerView;
