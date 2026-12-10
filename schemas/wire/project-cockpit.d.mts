/** Public type contract for projecting domain data onto the cockpit HTTP DTO. */

import type { ProjectCockpitProjection } from './cockpit.v1.js';
import type { TaskDetailView } from './task-detail.v1.js';
/** Select schema-declared fields, validate the result, and return a detached cockpit projection. */
export function projectCockpitProjection(value: unknown): ProjectCockpitProjection;
/** ADR-375: select one complete Work view item's declared fields, validate it as the Task asked for, and return the detail DTO. */
export function projectTaskDetail(value: unknown, workItemId: string): TaskDetailView;
