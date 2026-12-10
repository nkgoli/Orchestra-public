/** Derives local upstream-capture authority from an active Task attempt. Session, assignment and project versions are rechecked across awaits and at the commit boundary. */
import { parseTaskGitUpstreamRefresh } from "../domain/index.js";
import type { ProjectGitUpstreamRefreshCommand } from "../domain/index.js";
import type { AggregateVersionPrecondition } from "../ports/index.js";
import type { AgentBridgeService } from "./agent-bridge-service.js";
import type { ConsultantTaskService } from "./consultant-task-service.js";
import type { ProjectWorkspaceAuthority } from "./project-workspace-service.js";

/** Ephemeral admission guards, never part of a persisted event or portable receipt. */
export interface TaskGitUpstreamCommitFence {
  readonly command: ProjectGitUpstreamRefreshCommand;
  readonly preconditions: () => readonly AggregateVersionPrecondition[];
  readonly assertCurrent: () => void;
}

/** Carries the validated project scope plus an ephemeral fence for the eventual workspace commit. */
export interface TaskGitUpstreamAuthority extends ProjectWorkspaceAuthority {
  readonly projectId: string;
  readonly validate: () => Promise<void>;
  readonly taskFence: TaskGitUpstreamCommitFence;
}

/** ADR-166: the Lead's exact Task grant delegates capture, never integration or publication. */
export async function createTaskGitUpstreamAuthority(subjectId: string, dependencies: {
  readonly bridge: Pick<AgentBridgeService, "captureExecutionSession">;
  readonly tasks: Pick<ConsultantTaskService, "validate">;
  readonly project: (projectId: string) => Promise<{
    readonly tenantId: string;
    readonly registryId: string;
    readonly registryVersion: number;
    readonly projectRevision: number;
  } | undefined>;
  readonly isProjectActive: (projectId: string, revision: number) => boolean;
}): Promise<TaskGitUpstreamAuthority | undefined> {
  if (!subjectId.startsWith("agent-attempt:")) return undefined;
  let captured;
  try { captured = dependencies.bridge.captureExecutionSession(subjectId); }
  catch { throw taskGitUpstreamAuthorityChanged(); }
  const { packet } = captured;
  const contract = packet.task.executionContract;
  if ((packet.task.executionContractAuthor !== "projectManager" && packet.task.executionContractAuthor !== "human") || contract?.gitUpstreamRefresh === undefined) return undefined;
  let command: ProjectGitUpstreamRefreshCommand;
  try {
    if (contract.action !== "work" || contract.remoteExecution !== undefined) throw taskGitUpstreamAuthorityChanged();
    command = parseTaskGitUpstreamRefresh(contract.gitUpstreamRefresh, contract.action, contract.git, contract.remoteExecution)!;
  } catch { throw taskGitUpstreamAuthorityChanged(); }
  const projectId = packet.task.scope.projectId;
  let projectRevision: number | undefined;
  let preconditions: readonly AggregateVersionPrecondition[] | undefined;
  let classification: readonly string[] = [];

  /** Rechecks synchronous session and active-project guards immediately before using captured authority. */
  const assertCurrent = () => {
    try {
      captured.assertCurrent();
      if (projectRevision === undefined || !dependencies.isProjectActive(projectId, projectRevision)) {
        throw taskGitUpstreamAuthorityChanged();
      }
    } catch { throw taskGitUpstreamAuthorityChanged(); }
  };

  /** Refreshes Task and registry preconditions only after the same owner, contract and project revision have survived every asynchronous read. */
  const validate = async () => {
    // Never reuse a previously checked version after a failed asynchronous validation.
    preconditions = undefined;
    try {
      captured.assertCurrent();
      const task = await dependencies.tasks.validate(packet);
      captured.assertCurrent();
      const owner = task.assignments.findLast(({ active }) => active)?.owner;
      const currentContract = task.executionContract;
      if (task.id !== packet.task.workItemId || task.projectId !== projectId || task.tenantId !== packet.task.scope.tenantId ||
          task.lifecycle !== "IN_PROGRESS" || task.kind === "epic" || task.kind === "feature" ||
          task.assignmentGeneration !== packet.task.assignmentGeneration || owner?.kind !== "agent" || owner.id !== packet.agentId ||
          (owner.agentAttemptId !== undefined && owner.agentAttemptId !== packet.attemptId) ||
          (owner.executorId !== undefined && owner.executorId !== packet.executorId) ||
          currentContract?.action !== "work" || currentContract.remoteExecution !== undefined ||
          JSON.stringify(parseTaskGitUpstreamRefresh(currentContract.gitUpstreamRefresh, currentContract.action,
            currentContract.git, currentContract.remoteExecution)) !== JSON.stringify(command)) {
        throw taskGitUpstreamAuthorityChanged();
      }
      const project = await dependencies.project(projectId);
      if (project === undefined || project.tenantId !== task.tenantId ||
          (projectRevision !== undefined && project.projectRevision !== projectRevision)) throw taskGitUpstreamAuthorityChanged();
      projectRevision ??= project.projectRevision;
      assertCurrent();
      classification = task.classification;
      preconditions = [
        { aggregateType: "workItem", aggregateId: task.id, expectedVersion: task.version },
        { aggregateType: "project_registry", aggregateId: project.registryId, expectedVersion: project.registryVersion },
      ];
    } catch { throw taskGitUpstreamAuthorityChanged(); }
  };
  await validate();
  return {
    tenantId: packet.task.scope.tenantId, subjectId, actorId: packet.agentId, agentAttemptId: packet.attemptId,
    correlationId: `git-upstream:${packet.attemptId}`, classification, projectId, validate,
    taskFence: {
      command,
      /** Returns an isolated copy of the last successful validation; failed validation clears this evidence. */
      preconditions: () => {
        assertCurrent();
        if (preconditions === undefined) throw taskGitUpstreamAuthorityChanged();
        return structuredClone(preconditions);
      },
      assertCurrent,
    },
  };
}

/** Returns the stable conflict reason when captured Task authority can no longer authorize upstream capture. */
export function taskGitUpstreamAuthorityChanged(): Error {
  const reason = "PROJECT_GIT_UPSTREAM_TASK_AUTHORITY_CHANGED";
  return Object.assign(new Error(reason), { statusCode: 409, orchestraReasonCode: reason });
}
