/** Direct evidence sources for a Task's startup brief and its related-work reader. */
import type { ProjectJiraItem } from "../domain/index.js";
import type { ManagedWorkTaskContext, TaskPredecessorRelation } from "../ports/index.js";

/** A refreshed, full Task record supersedes relationship claims from an earlier attempt packet. */
export function taskPredecessors(items: readonly ProjectJiraItem[], task: ManagedWorkTaskContext, current?: ProjectJiraItem) {
  const links = new Map<string, TaskPredecessorRelation>();
  const review = current && current.detail !== "summary"
    ? current.executionContract?.reviewTask : task.executionContract?.reviewTask ?? task.managerTask?.reviewTask;
  if (review?.kind === "consolidatedReview") links.set(review.subjectWorkItemId, "reviewSubject");
  if (review?.kind === "findingFix" || review?.kind === "focusedRecheck") links.set(review.reviewWorkItemId, "sourceReview");
  if (review?.kind === "focusedRecheck") links.set(review.fixWorkItemId, "fixToRecheck");
  const dependencies = current?.dependencyWorkItemIds ?? task.dependencyWorkItemIds ?? [];
  for (const id of dependencies) if (!links.has(id)) links.set(id, "dependency");
  const fixOf = current?.request?.fixOf;
  if (fixOf) {
    for (const item of items) {
      if (item.level === "task" && item.request?.requestId === fixOf && !links.has(item.id)) links.set(item.id, "requestFixSource");
    }
  }
  links.delete(task.workItemId);
  return { links, review, dependencies };
}
