/** Route lazy Work and Memory tabs to their supplied projections and exact record/item details. */

import type { MemoryInspectorView as MemoryInspectorProjection } from "../core/memory-inspector.js";
import type { TaskWorkingSetAuditView } from "../core/task-working-set-audit.js";
import type { WorkHierarchyProjection } from "../core/work-hierarchy.js";
import type { AgentActivityProjection } from "../core/agent-activity.js";
import type { WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import {
  MemoryInspectorView,
  MemoryRecordDetailView,
  type MemoryInspectorViewProps,
} from "./MemoryInspectorView.js";
import type { WorkRecoveryContext } from "./WorkRecovery.js";
import type { WorkResultContext } from "./WorkResult.js";
import { WorkHierarchyView, WorkItemDetailView } from "./WorkHierarchyView.js";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import type { ProjectPlanDecision } from "../core/project-plan.js";

type GovernanceWorkspaceViewProps =
  | {
      readonly kind: "memory";
      readonly projection?: MemoryInspectorProjection;
      readonly commands?: MemoryInspectorViewProps["commands"];
      readonly onOpenRecord?: (recordId: string, title: string) => void;
      readonly openRecordIds?: readonly string[];
      /** Present for a single-record detail tab; absent for the memory map. */
      readonly recordId?: string;
    }
  | {
      readonly kind: "work";
      readonly projectId: string;
      readonly projection?: WorkHierarchyProjection;
      readonly results?: WorkResultContext | undefined;
      readonly recovery?: WorkRecoveryContext | undefined;
      readonly agentActivity?: AgentActivityProjection | undefined;
      readonly agents: readonly WorkspaceAgent[];
      readonly loadTaskWorkingSetAudit?: (
        projectId: string,
        taskId: string,
      ) => Promise<TaskWorkingSetAuditView | null>;
      readonly activeWorkItemRoute?: string;
      readonly onOpenThreadRoute?: (threadRoute: string) => void;
      readonly onOpenWorkItem?: (item: WorkHierarchyItem) => void;
      readonly openWorkItemIds?: readonly string[];
      /** Present for a single-item detail tab; absent for the hierarchy tree. */
      readonly workItemId?: string;
      /** ADR-256: reads Task token usage and continues a Task paused at its budget. */
      readonly taskUsageClient?: TaskUsageClientPort;
      /** ADR-311/312: the human's typed plan decisions from the planning board. */
      readonly onPlanDecision?: (decision: ProjectPlanDecision) => Promise<boolean>;
    };

/** One lazy governance chunk keeps Work and Memory out of the main workspace bundle. */
export default function GovernanceWorkspaceView(props: GovernanceWorkspaceViewProps) {
  if (props.kind === "memory") {
    if (props.recordId !== undefined) {
      if (props.projection === undefined) {
        return (
          <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
            <strong>Memory record unavailable</strong>
            <p>The project-memory projection is not available yet.</p>
          </div>
        );
      }
      return (
        <MemoryRecordDetailView
          projection={props.projection}
          recordId={props.recordId}
          {...(props.commands === undefined ? {} : { commands: props.commands })}
        />
      );
    }
    return (
      <MemoryInspectorView
        {...(props.projection === undefined ? {} : { projection: props.projection })}
        {...(props.commands === undefined ? {} : { commands: props.commands })}
        {...(props.onOpenRecord === undefined ? {} : { onOpenRecord: props.onOpenRecord })}
        {...(props.openRecordIds === undefined ? {} : { openRecordIds: props.openRecordIds })}
      />
    );
  }
  if (props.projection === undefined) {
    return (
      <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
        <strong>Work unavailable</strong>
        <p>The project&apos;s Tasks could not be loaded yet. They appear here once Orchestra reads them.</p>
      </div>
    );
  }
  const auditLoader =
    props.loadTaskWorkingSetAudit === undefined
      ? {}
      : {
          loadTaskWorkingSetAudit: (taskId: string) =>
            props.loadTaskWorkingSetAudit?.(props.projectId, taskId) ?? Promise.resolve(null),
        };

  if (props.workItemId !== undefined) {
    return (
      <WorkItemDetailView
        projection={props.projection}
        results={props.results}
        recovery={props.recovery}
        agentActivity={props.agentActivity}
        workItemId={props.workItemId}
        agents={props.agents}
        {...auditLoader}
        {...(props.taskUsageClient === undefined ? {} : { taskUsage: { projectId: props.projectId, client: props.taskUsageClient } })}
        {...(props.onOpenThreadRoute === undefined
          ? {}
          : { onOpenThread: props.onOpenThreadRoute })}
      />
    );
  }

  return (
    <WorkHierarchyView
      projection={props.projection}
      results={props.results}
      recovery={props.recovery}
      agentActivity={props.agentActivity}
      agents={props.agents}
      projectId={props.projectId}
      {...(props.activeWorkItemRoute === undefined
        ? {}
        : { activeWorkItemRoute: props.activeWorkItemRoute })}
      {...(props.onOpenWorkItem === undefined
        ? {}
        : { onOpenWorkItem: props.onOpenWorkItem })}
      {...(props.openWorkItemIds === undefined
        ? {}
        : { openWorkItemIds: props.openWorkItemIds })}
      {...(props.onPlanDecision === undefined
        ? {}
        : { onPlanDecision: props.onPlanDecision })}
    />
  );
}
