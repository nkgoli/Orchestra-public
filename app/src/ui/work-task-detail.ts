/** UI-133: request and Task results share a cancellable, version-bound detail read. */
import { useEffect, useState } from "react";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";

/** ADR-375: a Task's summary with the details read for it, which the cockpit leaves out of a summary. */
export function withTaskDetail(summary: WorkHierarchyItem, detail: WorkHierarchyItem): WorkHierarchyItem {
  const { detail: _summary, ...rest } = summary;
  return { ...rest, description: detail.description, executionContract: detail.executionContract, checks: detail.checks,
    evidence: detail.evidence, submissions: detail.submissions, resolutionProposal: detail.resolutionProposal,
    latestResolution: detail.latestResolution };
}

/**
 * ADR-375: read a Task's complete item when its tab opens and the cockpit has only its summary, again when its version changes. A
 * failed read can be tried again; without a client the summary is shown as it is.
 */
export function useTaskDetail(taskUsage: { readonly projectId: string; readonly client: TaskUsageClientPort } | undefined, workItemId: string,
  version: number | undefined, needed: boolean): {
  readonly status: "idle" | "loading" | "failed" | "loaded"; readonly item?: WorkHierarchyItem; readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ readonly key: string; readonly status: "loading" | "failed" | "loaded"; readonly item?: WorkHierarchyItem }>();
  const client = needed ? taskUsage?.client : undefined;
  const projectId = taskUsage?.projectId;
  const key = `${projectId ?? ""}\0${workItemId}\0${version ?? ""}\0${attempt}`;
  useEffect(() => {
    if (client?.loadTaskDetail === undefined || projectId === undefined) return;
    const controller = new AbortController();
    setState({ key, status: "loading" });
    client.loadTaskDetail(projectId, workItemId, controller.signal)
      .then(({ item }) => {
        if (controller.signal.aborted) return;
        if (item.id !== workItemId || (version !== undefined && item.version !== version)) {
          setState({ key, status: "failed" });
          return;
        }
        setState({ key, status: "loaded", item });
      })
      .catch(() => { if (!controller.signal.aborted) setState({ key, status: "failed" }); });
    return () => controller.abort();
  }, [client, projectId, workItemId, version, key]);
  const current = state?.key === key ? state : undefined;
  return { status: current?.status ?? (client?.loadTaskDetail === undefined ? "idle" : "loading"),
    ...(current?.item === undefined ? {} : { item: current.item }), retry: () => setAttempt((value) => value + 1) };
}
