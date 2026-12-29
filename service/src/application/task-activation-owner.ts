/** Addressed Task activation ownership and failure delivery. Human-directed starts preserve the selected agent configuration; managed starts wait for a subagent slot (ADR-276), use durable admission retries and route unresolved failures to Manager attention. */
import { canonicalize, dependencySatisfied, providerSessionAccount, resolveTeamAgent, sameWorkItemDefinition, type CanonicalValue, type RegisteredProject, type WorkItemState } from "../domain/index.js";
import type { ManagedWorkTaskContext, OperationalDiagnosticEvent } from "../ports/index.js";
import type { ManagerJiraCommandService, ManagerJiraActivation } from "./manager-jira-command-service.js";
import type { ManagedTaskActivationService } from "./managed-task-activation-service.js";
import type { ManagerAttentionService, ManagerAttentionAuthority } from "./manager-attention-service.js";
import type { WorkItemService, WorkItemCommandAuthority } from "./work-item-service.js";
import type { QueuedManagerTurn } from "./manager-turn-owner.js";
import type { ProviderSessionWaits } from "./provider-session-waits.js";
import { taskResources } from "./task-scheduling.js";
import type { SubagentTurnSlots } from "./subagent-turn-slots.js";
import { AgentExecutionPausedError } from "./agent-execution-control.js";
import { subagentProfileId } from "../domain/index.js";
import { ExecutionFailureError, executionHoldKind, executionFailureOf, executionFailureRetryable, executionFailureProviderResetAt, executionFailureNeedsRuntimeReconciliation } from "../ports/index.js";

/** Owns addressed dispatch, exact-assignee fences and activation-failure delivery. */
export class TaskActivationOwner {
  readonly #agents = new Map<string, { readonly projectId: string; readonly agentId: string; readonly workItemId: string; readonly assignmentGeneration: number | undefined }>();
  readonly #runs = new Map<string, Promise<void>>();
  readonly #completed = new Set<string>();
  /** Bind project/Task authority, context refresh, executor and failure delivery dependencies for addressed dispatch. */
  constructor(private readonly dependencies: {
    /** ADR-293: the turn lock of a model server on this machine or network the agent's profile uses, if any. */
    readonly localModelEndpoint?: (project: RegisteredProject, agentId: string) => Promise<string | undefined>;
    readonly paused?: (projectId: string, agentId: string) => Promise<boolean>;
    readonly providerWaits?: ProviderSessionWaits;
    readonly reconcileRuntime?: (project: RegisteredProject, workItemId: string) => Promise<void>;
    readonly tenantId: string;
    readonly now: () => string;
    readonly digest: (value: string) => string;
    readonly commands: Pick<ManagerJiraCommandService, "activate" | "automatedWorkGroups"> | undefined;
    readonly managedTaskActivations: Pick<ManagedTaskActivationService, "run">;
    readonly slots: Pick<SubagentTurnSlots, "run">;
    readonly interruptedWorkItems: Pick<WorkItemService, "read"> & Partial<Pick<WorkItemService, "readAtVersion">>;
    readonly managerAttention: Pick<ManagerAttentionService, "recordPending" | "readSourceReceipt">;
    readonly managerJiraAuthority: (project: RegisteredProject, sourceId: string) => WorkItemCommandAuthority;
    readonly managerAttentionAuthority: (projectId: string, sourceId: string) => ManagerAttentionAuthority;
    readonly refreshTaskContext: (task: ManagedWorkTaskContext, agentId: string) => Promise<ManagedWorkTaskContext>;
    readonly project: (projectId: string) => Promise<RegisteredProject | undefined>;
    readonly active: (project: RegisteredProject) => boolean;
    readonly recordHumanCommandReceipt: (project: RegisteredProject, sourceId: string, workItemId: string, status: "rejected", reasonCode: string, clientRef: string) => Promise<unknown>;
    readonly queueManagerTurn: (input: QueuedManagerTurn) => unknown;
    readonly safeReasonCode: (error: unknown) => string;
    readonly diagnostic: (event: OperationalDiagnosticEvent) => Promise<void>;
  }) {}
  busyAgent(projectId: string, agentId: string): boolean {
    return [...this.#agents.values()].some(owner => owner.projectId === projectId &&
      (owner.agentId === agentId || subagentProfileId(owner.agentId) === agentId));
  }
  /** Exact assignment custody survives unrelated Task bookkeeping while an activation is preparing or retrying. */
  owns(projectId: string, workItemId: string, agentId: string, assignmentGeneration: number): boolean {
    return [...this.#agents.values()].some(owner => owner.projectId === projectId && owner.workItemId === workItemId &&
      owner.agentId === agentId && owner.assignmentGeneration === assignmentGeneration);
  }
  /** Report whether this exact project/Task version has an in-process activation promise. */
  active(projectId: string, workItemId: string, version: number): boolean { return this.#runs.has([projectId, workItemId, version].join(":")); }
  /** Report pending activation work for the project, not the runtime’s complete activity state. */
  busy(projectId: string): boolean { return [...this.#runs.keys()].some(key => key.startsWith(projectId + ":")); }
  /** Expose a snapshot of tracked activation promises for lifecycle coordination. */
  pending(): readonly Promise<void>[] { return [...this.#runs.values()]; }
  // Direct commands skip the managed activation journal. Keep a failed admission
  // tied to its assignment and account without storing any account details.
  #humanHoldRef(project: RegisteredProject, agentId: string, taskId: string, generation: number): string {
    const agent = resolveTeamAgent(project.team, agentId);
    const account = agent?.runtimeKind && providerSessionAccount(agent.runtimeKind, agent);
    return `human-start:${this.dependencies.digest(JSON.stringify([taskId, generation, agentId, account]))}`;
  }

  /** Restore a direct Task's provider stop even when admission failed before any workspace existed. */
  async restoreHumanHold(project: RegisteredProject, sourceId: string, agentId: string, taskId: string, generation: number): Promise<boolean> {
    const waits = this.dependencies.providerWaits;
    if (!waits) return false;
    const ref = this.#humanHoldRef(project, agentId, taskId, generation);
    const receipt = await this.dependencies.managerAttention.readSourceReceipt(this.dependencies.tenantId, project.id, sourceId, ref);
    return receipt?.decisionAuthority === "human" && receipt.status === "rejected" && receipt.workItemId === taskId &&
      waits.requireChoice(project, agentId, taskId, generation, receipt.reasonCode);
  }

  /** Deduplicate one Task version, refresh its context and dispatch under current selection/assignment fences, routing failures by authorship. */
  queue(input: {
    readonly project: RegisteredProject;
    readonly sourceMessageId: string;
    readonly activation: ManagerJiraActivation;
  }): void {
    const managerJiraCommands = this.dependencies.commands;
    if (managerJiraCommands === undefined) {
      void this.dependencies.diagnostic({
        severity: "error",
        code: "MANAGER_JIRA_EXECUTOR_UNAVAILABLE",
        subsystem: "collaboration",
        stage: "executionDispatch",
        operationId: input.sourceMessageId,
        correlationId: `correlation:manager-jira:${input.sourceMessageId}`,
        projectId: input.project.id,
        retryable: true,
      });
      return;
    }
    const runKey = [
      input.project.id,
      input.activation.dispatch.workItemId,
      input.activation.taskContext.workItemVersion,
    ].join(":");
    if (this.#runs.has(runKey) || this.#completed.has(runKey)) {
      return;
    }
    const queuedAtMs = Date.parse(this.dependencies.now());
    const timing = (code: string, stage: string, startedAt: number, counters?: Readonly<Record<string, number>>) => {
      const durationMs = Math.max(0, Date.parse(this.dependencies.now()) - startedAt);
      const generation = input.activation.taskContext.assignmentGeneration;
      void Promise.resolve().then(() => this.dependencies.diagnostic({
        severity: "info", code, subsystem: "scheduler", stage, outcome: "succeeded",
        projectId: input.project.id, workItemId: input.activation.dispatch.workItemId,
        operationId: input.activation.dispatch.workItemId, correlationId: input.activation.taskContext.scope.journeyId,
        ...(generation === undefined ? {} : { assignmentGeneration: String(generation) }),
        durationMs, ...(counters === undefined ? {} : { counters }),
      })).catch(() => undefined);
    };
    let activationSucceeded = false;
    let runtimeInterrupted = false;
    this.#agents.set(runKey, { projectId: input.project.id, agentId: input.activation.dispatch.targetAgentId,
      workItemId: input.activation.dispatch.workItemId, assignmentGeneration: input.activation.taskContext.assignmentGeneration });

    // A committed handover is durable while a team revision prepares. Admission waits for that
    // exact project to be active again; this is neither a failed command nor authority to retry.
    const inactiveProject = new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
    const assertRunning = async () => {
      if (await this.dependencies.paused?.(input.project.id, input.activation.dispatch.targetAgentId)) throw new AgentExecutionPausedError();
      const current = await this.dependencies.project(input.project.id);
      if (current?.revision !== input.project.revision || !this.dependencies.active(current)) throw inactiveProject;
    };
    const run = (async () => {
      await assertRunning();
      // Refresh retained Task facts immediately before addressed execution; the activation journal supplies the optional executor-entry checkpoint.
      const invoke = async (beforeExecution?: (attemptId?: string) => Promise<void>) => {
        await assertRunning();
        const contextStartedAt = Date.parse(this.dependencies.now());
        const taskContext = await this.dependencies.refreshTaskContext(input.activation.taskContext, input.activation.dispatch.targetAgentId);
        timing("TASK_ACTIVATION_CONTEXT_PREPARED", "executionDispatch:context", contextStartedAt);
        await assertRunning();
        await managerJiraCommands.activate({
          ...input.activation,
          taskContext,
        }, async attemptId => {
          // Assignment/preparation may await a project replacement, including on human-directed
          // and legacy starts that do not pass through the managed admission journal.
          await assertRunning();
          await beforeExecution?.(attemptId);
        });
      };
      const task = input.activation.taskContext;
      const agentId = input.activation.dispatch.targetAgentId;
      // A deferred start has no execution checkpoint. Re-enter normal admission
      // with the original assignment and fresh authority when the provider resets.
      const deferStart = () => task.assignmentGeneration !== undefined && this.dependencies.providerWaits?.defer(
        input.project, agentId, task.workItemId, task.assignmentGeneration, async () => {
          if (!this.dependencies.active(input.project)) return;
          const state = await this.dependencies.interruptedWorkItems.read(task.workItemId, input.activation.authority);
          const owner = state?.assignments.findLast(item => item.active)?.owner;
          if (state?.lifecycle === "IN_PROGRESS" && state.waitKind === "NONE" && !state.reconciliationRequired &&
              state.assignmentGeneration === task.assignmentGeneration && owner?.kind === "agent" && owner.id === agentId) this.queue(input);
        });
      const direct = task.executionContract?.humanDirection;
      if (direct && task.assignmentGeneration !== undefined &&
          await this.restoreHumanHold(input.project, direct.sourceMessageId, agentId, task.workItemId, task.assignmentGeneration)) return;
      if (deferStart()) return;
      const groups = await managerJiraCommands.automatedWorkGroups({ tenantId: this.dependencies.tenantId, projectId: input.project.id });
      const group = groups.find(value => value.managerId === input.project.team.manager?.id && value.workItemIds.includes(task.workItemId));
      const managed = group !== undefined && task.executionContract?.humanDirection === undefined;
      // ADR-382: the Task's record at the version its start was queued for, replayed once, defines the work the start was given.
      let queuedAt: Promise<WorkItemState | undefined> | undefined;
      const definitionUnchanged = async (current: WorkItemState): Promise<boolean> => {
        const readAtVersion = this.dependencies.interruptedWorkItems.readAtVersion?.bind(this.dependencies.interruptedWorkItems);
        if (readAtVersion === undefined) return false;
        queuedAt ??= readAtVersion(task.workItemId, task.workItemVersion, input.activation.authority).catch(() => undefined);
        const bound = await queuedAt;
        return bound !== undefined && sameWorkItemDefinition(bound, current);
      };
      // ADR-276: an Agent-delegated start waits for a subagent slot before its activation journal entry,
      // so a queued Task stays not-started across restart. Human-directed starts never wait but count.
      const exclusiveKey = await this.dependencies.localModelEndpoint?.(input.project, input.activation.dispatch.targetAgentId);
      const slotRequestedAt = Date.parse(this.dependencies.now());
      await this.dependencies.slots.run(input.project.id, task.workItemId, managed ? "start" : "immediate", async () => {
        timing("TASK_ACTIVATION_SLOT_ACQUIRED", "executionDispatch:slot", slotRequestedAt, {
          queuedToSlotMs: Math.max(0, Date.parse(this.dependencies.now()) - queuedAtMs),
        });
        await assertRunning();
        if (deferStart()) return; // A sibling may have hit the limit while we waited for a slot.
        if (!managed) {
          await invoke(task.executionContract?.humanDirection === undefined ? undefined : async () => {
            const current = await this.dependencies.project(input.project.id);
            const agentId = input.activation.dispatch.targetAgentId;
            const before = resolveTeamAgent(input.project.team, agentId);
            const after = current === undefined ? undefined : resolveTeamAgent(current.team, agentId);
            const selection = (agent: typeof before) => agent === undefined ? undefined : [agent.id, agent.runtimeKind,
              agent.configuredModel, agent.configuredReasoningEffort, agent.configuredSpeed, agent.executionBackendId, agent.providerProfileId];
            if (before === undefined || after === undefined) throw new Error("HUMAN_COMMAND_AGENT_SELECTION_CHANGED");
            // ADR-336: the person's own settings change since the command is not a substitution. The Task
            // runs with the current settings, and the change is noted.
            if (JSON.stringify(selection(before)) !== JSON.stringify(selection(after))) {
              await this.dependencies.diagnostic({ severity: "warning", code: "HUMAN_COMMAND_AGENT_SELECTION_CHANGED", subsystem: "collaboration",
                stage: "executionDispatch", operationId: input.activation.dispatch.workItemId,
                correlationId: `correlation:human-command:${input.sourceMessageId}`, projectId: input.project.id,
                workItemId: input.activation.dispatch.workItemId });
            }
          });
          activationSucceeded = true;
          return;
        }
        const result = await this.dependencies.managedTaskActivations.run({ workItemId: task.workItemId,
          assignmentGeneration: task.assignmentGeneration!, sourceMessageId: group.sourceMessageId,
          authority: this.dependencies.managerJiraAuthority(input.project, group.sourceMessageId),
          binding: { agentId: input.activation.dispatch.targetAgentId,
            contractHash: this.dependencies.digest(canonicalize({
              contract: task.executionContract, planVersionId: task.scope.planVersionId,
              taskId: task.scope.taskId, requirementRefs: task.requirementRefs,
              acceptanceCriteriaRefs: task.acceptanceCriteriaRefs,
              agent: resolveTeamAgent(input.project.team, input.activation.dispatch.targetAgentId),
            } as unknown as CanonicalValue)) },
          // A retry keeps its original selection only while project revision, assignment, the work's definition and successful
          // dependencies still match. ADR-382: a change to anything else (a new priority, a dependency moved by a restart) does not
          // drop the start, as it no longer stops a running subagent (ADR-380).
          isCurrent: async () => {
            const project = await this.dependencies.project(input.project.id);
            if (project?.revision !== input.project.revision || !this.dependencies.active(project)) return false;
            const state = await this.dependencies.interruptedWorkItems.read(task.workItemId, input.activation.authority);
            const owner = state?.assignments.findLast(value => value.active)?.owner;
            if (!(state?.lifecycle === "IN_PROGRESS" && state.waitKind === "NONE" && !state.reconciliationRequired &&
              state.assignmentGeneration === task.assignmentGeneration &&
              owner?.kind === "agent" && owner.id === input.activation.dispatch.targetAgentId)) return false;
            if (state.version !== task.workItemVersion && !await definitionUnchanged(state)) return false;
            for (const link of state.links.filter(value => value.kind === "depends_on" && value.hard && value.sourceId === state.id)) {
              const dependency = await this.dependencies.interruptedWorkItems.read(link.targetId, input.activation.authority);
              if (dependency === undefined || !dependencySatisfied(project.team, dependency, state)) return false;
            }
            return true;
          },
          activate: invoke,
        });
        if (result.status === "failed") {
          // Install the shared hold before releasing this slot to the next Task.
          if (task.assignmentGeneration !== undefined) this.dependencies.providerWaits?.requireChoice(input.project,
            agentId, task.workItemId, task.assignmentGeneration, result.failure?.cause ?? result.reasonCode,
            executionFailureProviderResetAt(result.failure));
          throw result.failure === undefined ? new Error(result.reasonCode) : new ExecutionFailureError(result.failure);
        }
        // Recovery of a dispatched attempt is handled by queueCurrentTaskRecovery.
        activationSucceeded = result.status === "completed";
      }, taskResources(exclusiveKey, [task.managerTask?.summary, task.outcomeRef].join("\n"), task.executionContract), input.activation.rank);
    })()
      .catch(async (error: unknown) => {
        if (error === inactiveProject) return;
        if (error instanceof AgentExecutionPausedError || this.dependencies.safeReasonCode(error) === "AGENT_EXECUTION_PAUSED" ||
          /^(?:PERSISTENT_BACKEND_)?(?:CANCELLED|USER_CANCELLED|ABORTED)$/u.test(this.dependencies.safeReasonCode(error)) &&
          await this.dependencies.paused?.(input.project.id, input.activation.dispatch.targetAgentId)) {
          return;
        }
        const reasonCode = this.dependencies.safeReasonCode(error);
        const executionFailure = executionFailureOf(error);
        const task = input.activation.taskContext;
        const cause = executionFailure?.cause ?? reasonCode;
        const agentId = input.activation.dispatch.targetAgentId;
        if (task.assignmentGeneration !== undefined && this.dependencies.providerWaits?.requireChoice(input.project,
            agentId, task.workItemId, task.assignmentGeneration, cause, executionFailureProviderResetAt(executionFailure))) {
          const direct = task.executionContract?.humanDirection;
          // The Task budget ledger already records its own holds and grants.
          if (direct && executionHoldKind(cause) !== "task") {
            await this.dependencies.recordHumanCommandReceipt(input.project, direct.sourceMessageId, task.workItemId, "rejected",
              cause, this.#humanHoldRef(input.project, agentId, task.workItemId, task.assignmentGeneration));
          }
          return;
        }
        if (this.dependencies.reconcileRuntime !== undefined && executionFailureNeedsRuntimeReconciliation(executionFailure)) {
          runtimeInterrupted = true;
          void this.dependencies.diagnostic({ severity: "warning", code: "TASK_RUNTIME_RECONCILIATION_PENDING",
            subsystem: "runtime", stage: "recovery", projectId: input.project.id,
            workItemId: input.activation.dispatch.workItemId, reasonCode, retryable: false }).catch(() => undefined);
          return;
        }
        if (input.activation.taskContext.executionContract?.humanDirection !== undefined) {
          await this.dependencies.recordHumanCommandReceipt(input.project, input.sourceMessageId, input.activation.dispatch.workItemId,
            "rejected", reasonCode, `human-activation:${input.activation.dispatch.workItemId}:${input.activation.taskContext.workItemVersion}`);
          return;
        }
        await this.dependencies.diagnostic({
          severity: "error",
          code: "MANAGER_JIRA_ACTIVATION_FAILED",
          subsystem: "collaboration",
          stage: "executionDispatch",
          operationId: input.activation.dispatch.workItemId,
          correlationId: `correlation:manager-jira:${input.sourceMessageId}`,
          projectId: input.project.id,
          workItemId: input.activation.dispatch.workItemId,
          reasonCode,
          retryable: executionFailure === undefined ? false : executionFailureRetryable(executionFailure),
        });
        // Use a stable failure source so durable attention can be retried without duplicating the Manager’s work notice.
        const reconciliationSourceId = [
          "reconciliation",
          input.activation.dispatch.workItemId,
          input.activation.taskContext.workItemVersion,
        ].join(":");
        try {
          await this.dependencies.managerAttention.recordPending(
            {
              sourceId: reconciliationSourceId,
              sourceKind: "reconciliation",
              workActivationFailure: {
                ...(executionFailure === undefined ? {} : { executionFailure }),
                attentionSourceId: reconciliationSourceId,
                workItemId: input.activation.dispatch.workItemId,
                workItemVersion: input.activation.taskContext.workItemVersion,
                agentId: input.activation.dispatch.targetAgentId,
                reasonCode,
                failedAt: this.dependencies.now(),
              },
            },
            this.dependencies.managerAttentionAuthority(
              input.project.id,
              reconciliationSourceId,
            ),
          );
          await this.dependencies.diagnostic({
            severity: "info",
            code: "MANAGER_JIRA_ACTIVATION_ATTENTION_RECORDED",
            subsystem: "collaboration",
            stage: "reconciliation",
            operationId: input.activation.dispatch.workItemId,
            correlationId: `correlation:manager-jira:${input.sourceMessageId}`,
            projectId: input.project.id,
            workItemId: input.activation.dispatch.workItemId,
            retryable: false,
          });
          this.dependencies.queueManagerTurn({
            projectId: input.project.id,
            sourceMessageId: reconciliationSourceId,
            content: "",
            trigger: "reconciliation",
          });
        } catch (attentionError) {
          await this.dependencies.diagnostic({
            severity: "error",
            code: "MANAGER_JIRA_ACTIVATION_ATTENTION_FAILED",
            subsystem: "collaboration",
            stage: "reconciliation",
            operationId: input.activation.dispatch.workItemId,
            correlationId: `correlation:manager-jira:${input.sourceMessageId}`,
            projectId: input.project.id,
            workItemId: input.activation.dispatch.workItemId,
            reasonCode: this.dependencies.safeReasonCode(attentionError),
            retryable: true,
          });
        }
      });
    const tracked = run.finally(async () => {
      // Only successful activation is cached locally; inactive or recovery-required outcomes may be examined again.
      if (activationSucceeded) this.#completed.add(runKey);
      if (this.#runs.get(runKey) === tracked) { this.#runs.delete(runKey); this.#agents.delete(runKey); }
      if (runtimeInterrupted && this.dependencies.active(input.project)) {
        try { await this.dependencies.reconcileRuntime?.(input.project, input.activation.dispatch.workItemId); }
        catch (error) {
          void this.dependencies.diagnostic({ severity: "warning", code: "TASK_RUNTIME_RECONCILIATION_FAILED",
            subsystem: "runtime", stage: "recovery", projectId: input.project.id,
            workItemId: input.activation.dispatch.workItemId, reasonCode: this.dependencies.safeReasonCode(error),
            retryable: true }).catch(() => undefined);
        }
      }
    });
    this.#runs.set(runKey, tracked);
    void tracked.catch(() => undefined);
  }
}
