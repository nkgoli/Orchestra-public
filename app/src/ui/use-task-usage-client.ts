/** Load the Task usage client for an open work-item tab without making the pane own transport construction. */
import { useEffect, useState } from "react";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

/** Keep a client bound to its exact service bootstrap and discard late lazy-load results. */
export function useTaskUsageClient(bootstrap: ConnectionBootstrap | undefined, workItemOpen: boolean): TaskUsageClientPort | undefined {
  const [binding, setBinding] = useState<{
    readonly bootstrap: ConnectionBootstrap;
    readonly client: TaskUsageClientPort;
  }>();
  useEffect(() => {
    if (bootstrap === undefined || !workItemOpen) return;
    let active = true;
    void import("../client/task-usage.js").then(({ TaskUsageClient }) => {
      if (active) setBinding({ bootstrap, client: new TaskUsageClient(bootstrap) });
    });
    return () => { active = false; };
  }, [bootstrap, workItemOpen]);
  return binding !== undefined && binding.bootstrap === bootstrap ? binding.client : undefined;
}
