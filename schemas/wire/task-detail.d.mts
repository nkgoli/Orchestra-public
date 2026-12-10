/** ADR-375: one Task's complete Work view item. */
export type { TaskDetailView } from './task-detail.v1.js';
import type { TaskDetailView } from './task-detail.v1.js';
/** Validate one complete item of the Task asked for and return a detached copy. */
export function parseTaskDetail(value: unknown, workItemId: string): TaskDetailView;
