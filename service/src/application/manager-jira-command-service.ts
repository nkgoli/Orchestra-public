/** Apply authored Jira hierarchy commands and prepare exact-owner activations. Durable command and step records make materialization resumable; scope, assignments and explicit review remain authored inputs. */
import { compareStarts, projectTaskRanks, type StartRank } from "./task-scheduling.js";
import { taskWorkspacePreparationTiming } from "./task-workspace-preparation-timing.js";
import {
  canonicalize,
  completedTaskDependency,
  DEFAULT_ADJUSTABLE_LIMITS,
  limitAmount,
  isSubagentId,
  spawnSubagentId,
  subagentProfileId,
  validateWorkItemExecutionContract,
  validPreviewArtifactPolicy,
  WORK_ITEM_KINDS,
  WorkItemInvariantError,
  TaskReviewInvariantError,
  parseTaskGitUpstreamRefresh,
  projectTaskReviewFindings,
  type AgentDeliberationContract,
  type CanonicalValue,
  type ReviewTaskContract,
  type PlanVersionRecord,
  type TaskGitContract,
  type WorkItemExecutionContract,
  type WorkItemState,
  type HumanTaskDirection,
  type AdjustableLimitsPort,
} from "../domain/index.js";
import { validateNewChatroomRounds } from "./chatroom.js";
import { needsDependencyGitBinding } from "./task-dependency-base.js";
import type {
  ManagedWorkExecutorPort,
  ManagedWorkTaskContext,
  ManagerFeatureAssignment,
  ManagerJiraAction,
  ManagerProjectPlanContext,
  ManagerTurnDecision,
  OperationalDiagnosticsPort,
  ProjectInputAttachmentReference,
} from "../ports/index.js";
import type {
  WorkItemCommandAuthority,
  WorkItemService,
} from "./work-item-service.js";
import {
  orderDelegatedAssignments,
  type ManagerHierarchyCommandAuthority,
  type ManagerHierarchyCommandState,
  type ManagerHierarchyCommandJournalService,
} from "./manager-hierarchy-command-journal-service.js";

type ManagerWorkDecision = Extract<
  ManagerTurnDecision,
  { readonly kind: "projectWork" }
>;

type ManagerStartAction = Extract<
  ManagerJiraAction,
  { readonly action: "start" }
>;

export interface ManagerJiraCommandServiceDependencies {
  readonly workItems: Pick<
    WorkItemService,
    "read" | "create" | "ready" | "assign" | "start" | "link"
  >;
  readonly executor: ManagedWorkExecutorPort;
  /** A single optional snapshot for scheduling, never a condition for dispatch. */
  readonly projectWork?: (projectId: string) => Promise<readonly WorkItemState[]>;
  readonly hierarchyJournal: Pick<
    ManagerHierarchyCommandJournalService,
    "accept" | "complete" | "completed" | "load" | "pending" | "recordStep"
  >;
  readonly now: () => string;
  readonly digest: (value: string) => string;
  readonly uuid: (scope: string) => string;
  /** ADR-327: the human-set limits, such as how far ahead a chatroom round's deadline may be. */
  readonly limits?: AdjustableLimitsPort;
  readonly diagnostics?: OperationalDiagnosticsPort;
}

export interface ManagerJiraActivation {
  /** Ephemeral scheduling metadata. Never part of the Task contract or its binding. */
  readonly rank?: StartRank;
  readonly authority: WorkItemCommandAuthority;
  readonly dispatch: Parameters<ManagedWorkExecutorPort["assign"]>[0];
  readonly taskContext: ManagedWorkTaskContext;
}

// Order only starts already admitted by materialization. The receipt's Task IDs and
// the persisted dependency graph stay in their authored order.
async function rankedStarts(activations: ManagerJiraActivation[], tasks: WorkItemState[],
  read: ManagerJiraCommandServiceDependencies["projectWork"]) {
  if (!activations.length || !tasks.length) return activations;
  const projectId = tasks[0]!.projectId;
  // A snapshot failure after the command committed must not cause a duplicate request.
  const history = await read?.(projectId).catch(() => []) ?? [];
  const current = new Map(history.filter(task => task.projectId === projectId).map(task => [task.id, task]));
  for (const task of tasks) current.set(task.id, task);
  const ranks = projectTaskRanks(projectId, [...current.values()]);
  return activations.map(activation => ({
    ...activation, rank: ranks.get(activation.taskContext.workItemId) ?? {},
  })).sort((a, b) => compareStarts(a.rank, b.rank));
}

export interface ManagerJiraPlanResult {
  readonly sourceMessageId: string;
  readonly reply: string;
  readonly journeyId: string;
  /** The request grouping its Tasks: this command's journal identity (ADR-268). */
  readonly requestId: string;
  readonly taskIds: readonly string[];
  readonly activations: readonly ManagerJiraActivation[];
}

/** One authored plan Task as the materializer creates it (ADR-270). */
interface PlanTaskSpec {
  readonly replaces?: { readonly workItemId: string; readonly expectedVersion: number; readonly restart?: true };
  readonly clientRef: string;
  readonly agentId: string;
  readonly taskAction: "work" | "publishPreview" | "verifyPreview";
  readonly designSkill?: WorkItemExecutionContract["designSkill"];
  readonly helperProfileIds?: readonly string[];
  readonly reviewedAssets?: WorkItemExecutionContract["reviewedAssets"];
  readonly artifactPolicy?: WorkItemExecutionContract["artifactPolicy"];
  readonly previewOperationBudget?: number;
  readonly git?: TaskGitContract;
  readonly githubOperations?: WorkItemExecutionContract["githubOperations"];
  readonly gitUpstreamRefresh?: WorkItemExecutionContract["gitUpstreamRefresh"];
  readonly remoteExecution?: WorkItemExecutionContract["remoteExecution"];
  readonly deliberation?: AgentDeliberationContract;
  readonly research?: WorkItemExecutionContract["research"];
  readonly title: string;
  readonly description: string;
  readonly kind: Exclude<WorkItemState["kind"], "epic" | "feature">;
  readonly priority: WorkItemState["priority"];
  readonly acceptanceCriteria: readonly string[];
  readonly evidenceRequirements: readonly string[];
  readonly stopCondition: string;
  readonly reviewTask?: WorkItemExecutionContract["reviewTask"];
  readonly dependencyWorkItemIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
}

/** ADR-270: every plan command files flat Tasks only. */
interface PersistedManagerHierarchyCommand {
  readonly replaces?: { readonly workItemId: string; readonly expectedVersion: number; readonly restart?: true };
  readonly commandRef?: string;
  readonly manualReviewTaskRefs?: readonly string[];
  readonly executionPolicy?: "orchestra-owner-submission-v1";
  readonly humanDirection?: HumanTaskDirection;
  readonly tenantId: string;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly managerId: string;
  readonly decision: ManagerWorkDecision;
  readonly attachments: readonly ProjectInputAttachmentReference[];
}

interface PersistedAcceptedPlanCommand {
  readonly executionPolicy?: "orchestra-owner-submission-v1";
  readonly humanDirection?: HumanTaskDirection;
  readonly commandKind: "acceptedPlanMaterialization";
  readonly tenantId: string;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly managerId: string;
  readonly reply: string;
  readonly planId: string;
  readonly planVersion: PlanVersionRecord;
}

/**
 * Applies exact Project Lead Jira commands and mechanically addresses the
 * selected runtime (ADR-078).
 *
 * Materializes authored scope and records the applicable lifecycle policy.
 * ADR-207 permits mechanical outcome coordinates and routine settlement;
 * ownership, executable scope and explicit review remain authored decisions.
 * `activate` only delivers an already-committed assignment to the exact agent
 * named by the Project Lead; the resulting agent commands return through the
 * bridge as ordinary Jira/Project Chat input.
 */
export class ManagerJiraCommandService {
  readonly #dependencies: ManagerJiraCommandServiceDependencies;
  /** ADR-372/373: the replacement being reserved for each retired Task, so two callers never both pass the one-successor check. */
  readonly #reservations = new Map<string, Promise<unknown>>();

  /** Retain exact work-item commands, hierarchy journal and addressed executor dependencies for resumable materialization. */
  constructor(dependencies: ManagerJiraCommandServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Read one scoped journal snapshot for both projections in the Manager's project context. */
  async completedHierarchyContext(input: { tenantId: string; projectId: string }) {
    const completed = await this.#dependencies.hierarchyJournal.completed(input);
    return { projectPlans: this.#plansFromCompleted(completed), reviewGroups: this.#groupsFromCompleted(completed) };
  }

  /** Project completed authored plans carrying requirements, with an optional tail limit for Manager context. */
  async projectPlans(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerProjectPlanContext[]> {
    return this.#plansFromCompleted(await this.#dependencies.hierarchyJournal.completed(input), input.limit);
  }

  #plansFromCompleted(completed: readonly ManagerHierarchyCommandState[], limit?: number): readonly ManagerProjectPlanContext[] {
    if (
      limit !== undefined &&
      (!Number.isSafeInteger(limit) || limit < 1)
    ) {
      throw new Error("MANAGER_PROJECT_PLAN_LIMIT_INVALID");
    }
    const selected = limit === undefined
      ? completed
      : completed.slice(-limit);
    return selected.map((state) => {
      const command = readPersistedCommandMaybe(state.command);
      if (command === undefined) return undefined;
      if (command.decision.requirements === undefined) return undefined;
      return {
        sourceMessageId: command.sourceMessageId,
        requirements: structuredClone(command.decision.requirements),
        iteration: structuredClone(command.decision.iteration),
        features: structuredClone(command.decision.features),
      };
    }).filter((plan): plan is ManagerProjectPlanContext => plan !== undefined);
  }

  /** Recorded standing policy, confined to Tasks from this exact authored command. */
  async automatedWorkGroups(input: { tenantId: string; projectId: string }) {
    return this.#groupsFromCompleted(await this.#dependencies.hierarchyJournal.completed(input));
  }

  reviewGroupsInSnapshot(commands: readonly ManagerHierarchyCommandState[], verifying: ReadonlySet<string>) {
    if (verifying.size === 0) return [];
    return this.#groupsFromCompleted(commands.filter(state => state.status === "completed" &&
      Array.isArray(state.command["manualReviewTaskRefs"]) && state.command["manualReviewTaskRefs"].length > 0 &&
      state.completedStepIds.some(step => step.startsWith("work-item:") && verifying.has(step.slice("work-item:".length)))));
  }

  #groupsFromCompleted(commands: readonly ManagerHierarchyCommandState[]) {
    return commands.flatMap(state => {
      if ((state.command as Partial<PersistedAcceptedPlanCommand>).commandKind === "acceptedPlanMaterialization") {
        const accepted = readAcceptedPlanCommand(state.command);
        if (accepted.executionPolicy !== "orchestra-owner-submission-v1" || accepted.humanDirection) return [];
        return [{ sourceMessageId: accepted.sourceMessageId, managerId: accepted.managerId, manualWorkItemIds: [] as string[],
          workItemIds: state.completedStepIds.filter(id => id.startsWith("work-item:")).map(id => id.slice("work-item:".length)) }];
      }
      const command = readPersistedCommandMaybe(state.command);
      if (command?.executionPolicy !== "orchestra-owner-submission-v1" || command.humanDirection !== undefined) return [];
      return [{ sourceMessageId: command.sourceMessageId, managerId: command.managerId,
        manualWorkItemIds: (command.manualReviewTaskRefs ?? []).map(ref => this.#managerTaskWorkItemId(command.tenantId, command.projectId,
          `feature:${this.#uuid("feature", command.tenantId, command.projectId, command.sourceMessageId, ref)}`, command.sourceMessageId,
          `plan-task:${this.#uuid("plan-task", command.tenantId, command.projectId, command.commandRef === undefined ? command.sourceMessageId : `${command.sourceMessageId}:${command.commandRef}`, ref)}`)),
        workItemIds: state.completedStepIds.filter(id => id.startsWith("work-item:")).map(id => id.slice("work-item:".length)) }];
    });
  }

  /** Read one native delegation's saved decision and, if committed, its materialized Tasks. */
  async sourceDelegation(input: { readonly tenantId: string; readonly projectId: string; readonly sourceMessageId: string }): Promise<{
    readonly decision: ManagerWorkDecision;
    readonly committedWorkItemIds?: readonly string[];
  } | undefined> {
    const state = await this.#loadSourcePlan(input);
    if (state === undefined) return undefined;
    const command = readPersistedCommand(state.command);
    if (command.tenantId !== input.tenantId || command.projectId !== input.projectId || command.sourceMessageId !== input.sourceMessageId ||
      command.commandRef !== undefined || state.projectId !== input.projectId || state.sourceMessageId !== input.sourceMessageId) {
      throw new Error("MANAGER_HIERARCHY_COMMAND_INVALID");
    }
    return {
      decision: command.decision,
      ...(state.status === "completed" && command.executionPolicy === "orchestra-owner-submission-v1" && command.humanDirection === undefined
        ? { committedWorkItemIds: state.completedStepIds.filter(id => id.startsWith("work-item:")).map(id => id.slice("work-item:".length)) }
        : {}),
    };
  }

  /** Read the authored decision recorded under the source message’s hierarchy-command identity. */
  async sourcePlan(input: { readonly tenantId: string; readonly projectId: string; readonly sourceMessageId: string }): Promise<ManagerWorkDecision | undefined> {
    const state = await this.#loadSourcePlan(input);
    return state === undefined ? undefined : readPersistedCommand(state.command).decision;
  }

  #loadSourcePlan(input: { readonly tenantId: string; readonly projectId: string; readonly sourceMessageId: string }) {
    const commandId = `manager-hierarchy-command:${this.#uuid("manager-hierarchy-command", input.tenantId, input.projectId, input.sourceMessageId)}`;
    return this.#dependencies.hierarchyJournal.load(input.tenantId, commandId);
  }

  /**
   * ADR-373: resume a command persisted under this source exactly as it was filed, for a restart cut short; undefined when none
   * was persisted. Rebuilding it from today's state could differ from the journaled command and conflict with it.
   */
  async resumeSourcePlan(input: { readonly tenantId: string; readonly projectId: string; readonly sourceMessageId: string;
    readonly authority: WorkItemCommandAuthority }): Promise<ManagerJiraPlanResult | undefined> {
    const saved = await this.#loadSourcePlan(input);
    if (saved === undefined) return undefined;
    const command = readPersistedCommandMaybe(saved.command);
    return command === undefined ? undefined : this.#applyPersistedPlan(command, input.authority, saved.commandId);
  }

  /** A persisted replacement reserves one successor, including an interrupted materialization. */
  async replacementFor(input: { readonly tenantId: string; readonly projectId: string; readonly workItemId: string }) {
    const records = [...await this.#dependencies.hierarchyJournal.completed(input), ...await this.#dependencies.hierarchyJournal.pending(input)];
    const record = records.find(record => readPersistedCommandMaybe(record.command)?.replaces?.workItemId === input.workItemId);
    return record === undefined ? undefined : { sourceId: record.sourceMessageId, status: record.status,
      // ADR-373: whether the successor is a restart's copy, which a later restart of the same Task resumes until it is tombstoned.
      restart: readPersistedCommandMaybe(record.command)?.replaces?.restart === true,
      workItemIds: record.completedStepIds.filter(step => step.startsWith("work-item:")).map(step => step.slice("work-item:".length)) };
  }

  /** Validate scope and dependencies, persist the exact authored command and completion policy, then resume materialization from that journaled input. */
  async persistPlan(input: {
    readonly replaces?: { readonly workItemId: string; readonly expectedVersion: number; readonly restart?: true };
    readonly commandRef?: string;
    readonly manualReviewTaskRefs?: readonly string[];
    readonly executionPolicy?: "orchestra-owner-submission-v1";
    readonly humanDirection?: HumanTaskDirection;
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly managerId: string;
    readonly decision: ManagerWorkDecision;
    readonly authority: WorkItemCommandAuthority;
    readonly attachments: ReadonlyMap<string, ProjectInputAttachmentReference>;
  }): Promise<ManagerJiraPlanResult> {
    if (input.replaces === undefined) return this.#persistPlan(input);
    // The Agent's delegate_work(replaces) and the human's Reset and retry can retire the same Task at once: the check and the
    // journal write that reserves its successor run as one step per Task, so the second caller finds the first's reservation.
    const key = `${input.tenantId}\0${input.projectId}\0${input.replaces.workItemId}`;
    const run = (this.#reservations.get(key) ?? Promise.resolve()).then(() => this.#persistPlan(input), () => this.#persistPlan(input));
    const settled = run.then(() => undefined, () => undefined);
    this.#reservations.set(key, settled);
    void settled.then(() => { if (this.#reservations.get(key) === settled) this.#reservations.delete(key); });
    return run;
  }

  async #persistPlan(input: Parameters<ManagerJiraCommandService["persistPlan"]>[0]): Promise<ManagerJiraPlanResult> {
    if (input.replaces !== undefined) {
      const prior = await this.replacementFor({ ...input, workItemId: input.replaces.workItemId });
      if (prior !== undefined && prior.sourceId !== input.sourceMessageId) {
        throw Object.assign(new Error("MANAGER_JIRA_REPLACEMENT_EXISTS"), { statusCode: 409, orchestraReasonCode: "MANAGER_JIRA_REPLACEMENT_EXISTS" });
      }
    }
    if (input.humanDirection !== undefined &&
      (input.authority.actor.kind !== "user" || input.authority.actor.id !== input.humanDirection.actorId ||
        input.sourceMessageId !== input.humanDirection.sourceMessageId)) throw new Error("HUMAN_COMMAND_AUTHORITY_INVALID");
    try { await this.#validateProjectWorkTaskDependencies(input, input.authority); }
    catch (error) { throw delegationFailure(error); }
    await this.#validateDelegation(input.decision.features, input.attachments, input.projectId, input.authority);
    const coordinateSourceId = input.commandRef === undefined ? input.sourceMessageId : `${input.sourceMessageId}:${input.commandRef}`;
    const saved = await this.#dependencies.hierarchyJournal.load(input.tenantId,
      `manager-hierarchy-command:${this.#uuid("manager-hierarchy-command", input.tenantId, input.projectId, coordinateSourceId)}`);
    const policy = saved ? readPersistedCommand(saved.command).executionPolicy
      : input.humanDirection === undefined ? input.executionPolicy ?? "orchestra-owner-submission-v1" : undefined;
    const manualReviewTaskRefs = saved ? readPersistedCommand(saved.command).manualReviewTaskRefs
      : [...new Set([...(input.manualReviewTaskRefs ?? []), ...input.decision.features.filter(task => task.completion === "managerReview").map(task => task.clientRef)])];
    const command: PersistedManagerHierarchyCommand = {
      ...(input.replaces === undefined ? {} : { replaces: structuredClone(input.replaces) }),
      ...(input.commandRef === undefined ? {} : { commandRef: input.commandRef }),
      ...(manualReviewTaskRefs === undefined ? {} : { manualReviewTaskRefs }),
      ...(policy === undefined ? {} : { executionPolicy: policy }),
      ...(input.humanDirection === undefined ? {} : { humanDirection: structuredClone(input.humanDirection) }),
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceMessageId: input.sourceMessageId,
      managerId: input.managerId,
      decision: structuredClone(input.decision),
      attachments: [...input.attachments.values()]
        .map((attachment) => structuredClone(attachment))
        .sort((left, right) =>
          left.attachmentId.localeCompare(right.attachmentId)
        ),
    };
    const serialized = JSON.parse(JSON.stringify(command));
    const commandId = `manager-hierarchy-command:${this.#uuid(
      "manager-hierarchy-command",
      input.tenantId,
      input.projectId,
      coordinateSourceId,
    )}`;
    if (input.decision.features.some((feature) => feature.deliberation?.chatroom) &&
      await this.#dependencies.hierarchyJournal.load(input.tenantId, commandId) === undefined) {
      const completed = await this.projectPlans(input);
      const pending = await this.#dependencies.hierarchyJournal.pending(input);
      const prior = [...completed.flatMap((plan) => plan.features),
        ...pending.flatMap((entry) => readPersistedCommandMaybe(entry.command)?.decision.features ?? [])]
        .flatMap((feature) => feature.deliberation === undefined ? [] : [feature.deliberation]);
      validateNewChatroomRounds(input.decision.features, prior, this.#dependencies.now(),
        limitAmount(this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "chatroomDeadlineMinutes"));
    }
    const accepted = await this.#dependencies.hierarchyJournal.accept(
      {
        commandId,
        sourceMessageId: input.sourceMessageId,
        commandFingerprint: this.#dependencies.digest(
          JSON.stringify(["manager-hierarchy-command-v1", serialized]),
        ),
        command: serialized,
      },
      this.#journalAuthority(input.authority),
    );
    return this.#applyPersistedPlan(
      readPersistedCommand(accepted.command),
      input.authority,
      commandId,
    );
  }

  /** Materializes one human-accepted Plan Version without re-authoring it. */
  async persistAcceptedPlan(input: {
    readonly humanDirection?: HumanTaskDirection;
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly managerId: string;
    readonly reply: string;
    readonly planId: string;
    readonly planVersion: PlanVersionRecord;
    readonly authority: WorkItemCommandAuthority;
  }): Promise<ManagerJiraPlanResult> {
    await this.#validateAcceptedPlanCommand(input, input.authority);
    const commandId = `manager-hierarchy-command:${this.#uuid(
      "accepted-plan-materialization",
      input.tenantId,
      input.projectId,
      input.planId,
      input.planVersion.id,
    )}`;
    const existing = await this.#dependencies.hierarchyJournal.load(
      input.tenantId,
      commandId,
    );
    const policy = existing ? readAcceptedPlanCommand(existing.command).executionPolicy
      : input.humanDirection === undefined ? "orchestra-owner-submission-v1" as const : undefined;
    const command: PersistedAcceptedPlanCommand = {
      commandKind: "acceptedPlanMaterialization",
      ...(policy === undefined ? {} : { executionPolicy: policy }),
      ...(input.humanDirection === undefined ? {} : { humanDirection: input.humanDirection }),
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceMessageId: input.sourceMessageId,
      managerId: input.managerId,
      reply: input.reply,
      planId: input.planId,
      planVersion: structuredClone(input.planVersion),
    };
    if (existing?.status === "completed") {
      const persisted = readAcceptedPlanCommand(existing.command);
      this.#requireSameAcceptedPlan(persisted, command);
      return this.#acceptedPlanResult(persisted, existing.commandId, []);
    }
    const serialized = JSON.parse(JSON.stringify(command));
    const accepted = await this.#dependencies.hierarchyJournal.accept(
      {
        commandId,
        sourceMessageId: input.sourceMessageId,
        commandFingerprint: this.#dependencies.digest(
          JSON.stringify(["accepted-plan-materialization-v1", serialized]),
        ),
        command: serialized,
      },
      this.#journalAuthority(input.authority),
    );
    return this.#applyAcceptedPlan(
      readAcceptedPlanCommand(accepted.command),
      input.authority,
      commandId,
    );
  }

  /** Resume unfinished plan commands while leaving other command kinds to their owners; an optional failure callback isolates unrelated recovery. */
  async reconcilePendingPlans(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly authority: WorkItemCommandAuthority;
    readonly onFailure?: (failure: { readonly commandId: string; readonly sourceMessageId: string;
      readonly version: number; readonly error: unknown }) => Promise<void>;
  }): Promise<readonly ManagerJiraPlanResult[]> {
    const pending = await this.#dependencies.hierarchyJournal.pending({
      tenantId: input.tenantId,
      projectId: input.projectId,
    });
    const results: ManagerJiraPlanResult[] = [];
    for (const state of pending) {
      if (["managerMcp", "managedActivation", "humanProjectDecision", "humanOperatorRetry", "humanTaskRetry", "humanParentTask", "humanTaskReply", "humanTaskTakeoverAnswer"].includes(String(state.command["commandKind"]))) continue;
      try {
        const acceptedPlan = readAcceptedPlanCommandMaybe(state.command);
        results.push(acceptedPlan === undefined
          ? await this.#applyPersistedPlan(readPersistedCommand(state.command), input.authority, state.commandId)
          : await this.#applyAcceptedPlan(acceptedPlan, input.authority, state.commandId));
      } catch (error) {
        if (input.onFailure === undefined) throw error;
        // Preserve the unfinished command and report it; one bad plan must not
        // suppress unrelated recovery or the Manager's next response.
        await input.onFailure({ commandId: state.commandId, sourceMessageId: state.sourceMessageId,
          version: state.version, error });
      }
    }
    return results;
  }

  /** Materialize accepted milestones, Features, links and exact Tasks with durable step records before returning their prepared activations. */
  async #applyAcceptedPlan(
    input: PersistedAcceptedPlanCommand,
    authority: WorkItemCommandAuthority,
    commandId: string,
  ): Promise<ManagerJiraPlanResult> {
    await this.#validateAcceptedPlanCommand(input, authority);
    if (input.humanDirection !== undefined) authority = { ...authority, actor: { kind: "user", id: input.humanDirection.actorId } };
    const plan = input.planVersion;
    const journalAuthority = this.#journalAuthority(authority);
    const featureById = new Map(
      plan.content.features.map((feature) => [feature.featureId, feature]),
    );
    const taskWorkItemIds = new Map(
      plan.content.tasks.map((task) => {
        if (!featureById.has(task.featureId)) {
          throw new Error("MANAGER_ACCEPTED_PLAN_TASK_FEATURE_INVALID");
        }
        return [
          task.taskId,
          this.#managerTaskWorkItemId(
            input.tenantId,
            input.projectId,
            task.featureId,
            input.sourceMessageId,
            task.taskId,
          ),
        ] as const;
      }),
    );
    // ADR-270: the plan's features are authored outcome groups, not records. A
    // feature-level dependency becomes a dependency on every Task of that feature.
    const featureTaskIds = (featureId: string) => plan.content.tasks
      .filter((task) => task.featureId === featureId).map((task) => taskWorkItemIds.get(task.taskId)!);
    const activations: ManagerJiraActivation[] = [];
    const createdTasks: WorkItemState[] = [];
    for (const task of orderPlanTasks(plan.content.tasks)) {
      const feature = featureById.get(task.featureId);
      if (
        feature === undefined ||
        feature.assignedAgentId === undefined ||
        task.action === undefined ||
        task.acceptanceCriteria === undefined ||
        task.evidenceRequirements === undefined ||
        task.stopCondition === undefined
      ) {
        throw new Error("MANAGER_ACCEPTED_PLAN_TASK_CONTEXT_INVALID");
      }
      const taskDependencies = (task.dependsOnTaskIds ?? []).map((dependencyId) => {
        const workItemId = taskWorkItemIds.get(dependencyId);
        if (workItemId === undefined) {
          throw new Error("MANAGER_ACCEPTED_PLAN_TASK_DEPENDENCY_INVALID");
        }
        return workItemId;
      });
      const featureDependencies = (feature.dependsOnFeatureIds ?? []).flatMap((dependencyId) => {
        if (!featureById.has(dependencyId)) throw new Error("MANAGER_ACCEPTED_PLAN_DEPENDENCY_INVALID");
        return featureTaskIds(dependencyId);
      });
      const created = await this.#createPlanTask({
        tenantId: input.tenantId,
        projectId: input.projectId,
        sourceMessageId: input.sourceMessageId,
        managerId: input.managerId,
        planVersion: plan,
        planTask: task,
        identityScopeId: feature.featureId,
        ...(input.humanDirection === undefined ? {} : { humanDirection: input.humanDirection }),
        task: {
          clientRef: task.taskId,
          // ADR-273: the feature names a profile; each materialized Task spawns its own subagent.
          agentId: isSubagentId(feature.assignedAgentId) ? feature.assignedAgentId
            : spawnSubagentId(feature.assignedAgentId, "plan", plan.id, task.taskId),
          taskAction: task.action,
          ...(task.designSkill === undefined ? {} : { designSkill: task.designSkill }),
          ...(task.helperProfileIds === undefined ? {} : { helperProfileIds: [...task.helperProfileIds] }),
          ...(task.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(task.reviewedAssets) }),
          ...(task.artifactPolicy === undefined
            ? {}
            : { artifactPolicy: task.artifactPolicy }),
          ...(task.previewOperationBudget === undefined
            ? {}
            : { previewOperationBudget: task.previewOperationBudget }),
          ...(task.git === undefined ? {} : { git: structuredClone(task.git) }),
          ...(task.githubOperations === undefined ? {} : { githubOperations: structuredClone(task.githubOperations) }),
          ...(task.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(task.gitUpstreamRefresh) }),
          ...(task.remoteExecution === undefined
            ? {}
            : { remoteExecution: structuredClone(task.remoteExecution) }),
          title: task.title ?? feature.title ?? task.taskKey,
          description:
            task.description ?? feature.description ?? task.descriptionRef,
          kind: task.kind,
          priority: "P1",
          acceptanceCriteria: task.acceptanceCriteria,
          evidenceRequirements: task.evidenceRequirements,
          stopCondition: task.stopCondition,
          ...(task.reviewTask === undefined
            ? {}
            : { reviewTask: structuredClone(task.reviewTask) }),
          dependencyWorkItemIds: [...new Set([...taskDependencies, ...featureDependencies])],
        },
        authority,
        attachments: new Map(),
      });
      createdTasks.push(created.state);
      if (created.activation !== undefined) activations.push(created.activation);
      await this.#dependencies.hierarchyJournal.recordStep(
        commandId,
        `work-item:${created.state.id}`,
        journalAuthority,
      );
    }
    await this.#dependencies.hierarchyJournal.complete(commandId, journalAuthority);
    return this.#acceptedPlanResult(input, commandId, input.humanDirection ? activations : await rankedStarts(activations, createdTasks, this.#dependencies.projectWork));
  }

  /** Return the accepted plan's request and Task coordinates and only the activations produced by the current materialization pass. */
  #acceptedPlanResult(
    input: PersistedAcceptedPlanCommand,
    commandId: string,
    activations: readonly ManagerJiraActivation[],
  ): ManagerJiraPlanResult {
    return {
      sourceMessageId: input.sourceMessageId,
      reply: input.reply,
      journeyId: this.#acceptedPlanJourney(input),
      requestId: commandId,
      taskIds: input.planVersion.content.tasks.map((task) =>
        this.#managerTaskWorkItemId(
          input.tenantId,
          input.projectId,
          task.featureId,
          input.sourceMessageId,
          task.taskId,
        )
      ),
      activations,
    };
  }

  /** Derive the stable journey from tenant, project, plan identity and immutable version identity. */
  #acceptedPlanJourney(input: PersistedAcceptedPlanCommand): string {
    return `journey:${this.#uuid(
      "accepted-plan-journey",
      input.tenantId,
      input.projectId,
      input.planId,
      input.planVersion.id,
    )}`;
  }

  /** Check accepted-plan hierarchy membership, dependency ordering, exact owners and executable/review contracts before creating work. */
  async #validateAcceptedPlanCommand(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly planId: string;
    readonly planVersion: PlanVersionRecord;
  }, authority: WorkItemCommandAuthority): Promise<void> {
    const plan = input.planVersion;
    orderPlanTasks(plan.content.tasks);
    for (const task of plan.content.tasks) validateDelegatedContract({ ...task, clientRef: task.taskId });
    if (
      plan.requirementSetBinding.tenantId !== input.tenantId ||
      plan.requirementSetBinding.projectId !== input.projectId ||
      plan.content.milestones.length === 0 ||
      plan.content.features.length === 0 ||
      plan.content.tasks.length === 0
    ) throw new Error("MANAGER_ACCEPTED_PLAN_INVALID");
    const featureById = new Map(plan.content.features.map((feature) => [feature.featureId, feature]));
    if (featureById.size !== plan.content.features.length) {
      throw new Error("MANAGER_ACCEPTED_PLAN_INVALID");
    }
    const taskById = new Map(plan.content.tasks.map((task) => [task.taskId, task]));
    if (
      taskById.size !== plan.content.tasks.length ||
      plan.content.tasks.some((task) => {
        const feature = featureById.get(task.featureId);
        return feature === undefined ||
          task.milestoneId !== feature.milestoneId ||
          (task.dependsOnTaskIds ?? []).some((dependencyId) =>
            dependencyId === task.taskId || !taskById.has(dependencyId)
          );
      })
    ) {
      throw new Error("MANAGER_ACCEPTED_PLAN_TASK_CONTEXT_INVALID");
    }
    for (const milestone of plan.content.milestones) {
      const actual = plan.content.features
        .filter(({ milestoneId }) => milestoneId === milestone.milestoneId)
        .map(({ featureId }) => featureId);
      if (
        actual.length === 0 ||
        JSON.stringify([...actual].sort()) !== JSON.stringify([...milestone.featureIds].sort())
      ) throw new Error("MANAGER_ACCEPTED_PLAN_HIERARCHY_INVALID");
    }
    for (const feature of plan.content.features) {
      const tasks = plan.content.tasks.filter(
        (task) => task.featureId === feature.featureId,
      );
      if (
        tasks.length === 0 ||
        JSON.stringify([...feature.taskIds].sort()) !==
          JSON.stringify(tasks.map(({ taskId }) => taskId).sort()) ||
        feature.assignedAgentId === undefined ||
        tasks.some((task) =>
          task.assignedAgentId !== feature.assignedAgentId ||
          task.action === undefined ||
          task.acceptanceCriteria === undefined ||
          task.acceptanceCriteria.length === 0 ||
          task.evidenceRequirements === undefined ||
          task.evidenceRequirements.length === 0 ||
          task.stopCondition === undefined ||
          task.stopCondition.trim().length === 0
        ) ||
        (feature.dependsOnFeatureIds ?? []).some((id) => !featureById.has(id))
      ) throw new Error("MANAGER_ACCEPTED_PLAN_FEATURE_CONTEXT_INVALID");
    }
    for (const task of plan.content.tasks) {
      await this.#validateReviewTaskCreation(task.reviewTask, task.kind, task.assignedAgentId!, input.projectId, authority);
    }
  }

  /** Reject reuse of completed materialization for a different tenant, project, plan version or content hash. */
  #requireSameAcceptedPlan(
    left: PersistedAcceptedPlanCommand,
    right: PersistedAcceptedPlanCommand,
  ): void {
    if (
      left.tenantId !== right.tenantId ||
      left.projectId !== right.projectId ||
      left.planId !== right.planId ||
      left.planVersion.id !== right.planVersion.id ||
      left.planVersion.contentHash !== right.planVersion.contentHash
    ) throw new Error("MANAGER_ACCEPTED_PLAN_MATERIALIZATION_CONFLICT");
  }

  /** Resume authored hierarchy creation with retained human attribution and grouping, then create dependency-bound Tasks and journal completion. */
  async #applyPersistedPlan(
    input: PersistedManagerHierarchyCommand,
    authority: WorkItemCommandAuthority,
    commandId: string,
  ): Promise<ManagerJiraPlanResult> {
    await this.#validateProjectWorkTaskDependencies(input, authority);
    if (input.replaces !== undefined) {
      const previous = await this.#dependencies.workItems.read(input.replaces.workItemId, authority);
      // ADR-373: a restart files its copy before it retires the original (so the Tasks waiting on it move to the copy first),
      // and keeps a human-directed Task the human's; it only needs to be this project's executable Task.
      const restart = input.replaces.restart === true;
      if (input.decision.features.length !== 1 || !previous || previous.projectId !== input.projectId ||
          !previous.executionContract || previous.kind === "epic" || previous.kind === "feature" ||
          (!restart && (previous.version !== input.replaces.expectedVersion || previous.lifecycle !== "CLOSED" ||
            previous.resolutions.at(-1)?.code !== "WONT_DO" || previous.executionContract.humanDirection))) {
        throw Object.assign(new Error("MANAGER_JIRA_REPLACEMENT_NOT_RETIRED"),
          { statusCode: 409, orchestraReasonCode: "MANAGER_JIRA_REPLACEMENT_NOT_RETIRED" });
      }
    }
    // Recovery retains the actor recorded before materialization began.
    if (input.humanDirection !== undefined) authority = {
      ...authority, actor: { kind: "user", id: input.humanDirection.actorId },
    };
    const attachments = new Map(
      input.attachments.map((attachment) => [
        attachment.attachmentId,
        attachment,
      ]),
    );
    await this.#validateDelegation(input.decision.features, attachments, input.projectId, authority);
    const journalAuthority = this.#journalAuthority(authority);
    const coordinateSourceId = input.commandRef === undefined ? input.sourceMessageId : `${input.sourceMessageId}:${input.commandRef}`;
    const journeyId = this.#journeyId(
      input.tenantId,
      input.projectId,
      coordinateSourceId,
    );
    // ADR-270: only Tasks are filed. The iteration and feature coordinates stay
    // plan-content and Task identity inputs; they are never work-item records.
    const iterationId = `iteration:${this.#uuid(
      "iteration",
      input.tenantId,
      input.projectId,
      coordinateSourceId,
    )}`;
    const ordered = orderAssignments(input.decision.features);
    const coordinates = ordered.map((feature, index) => ({
      feature,
      featureId: `feature:${this.#uuid(
        "feature",
        input.tenantId,
        input.projectId,
        coordinateSourceId,
        feature.clientRef,
      )}`,
      planTaskId: `plan-task:${this.#uuid(
        "plan-task",
        input.tenantId,
        input.projectId,
        coordinateSourceId,
        feature.clientRef,
      )}`,
      planTaskKey: `PLAN-${String(index + 1)}`,
    }));
    const planVersion = this.#planVersion(
      {
        tenantId: input.tenantId,
        projectId: input.projectId,
        managerId: input.managerId,
        decision: input.decision,
        ...(input.humanDirection === undefined ? {} : { humanDirection: input.humanDirection }),
      },
      journeyId,
      iterationId,
      coordinates,
    );
    if (planVersion.content.tasks[0] === undefined) {
      throw new Error("MANAGER_JIRA_DECISION_HAS_NO_FEATURES");
    }
    const taskWorkItemIds = new Map(coordinates.map((coordinate) => [
      coordinate.feature.clientRef,
      this.#managerTaskWorkItemId(
        input.tenantId,
        input.projectId,
        coordinate.featureId,
        input.sourceMessageId,
        coordinate.planTaskId,
      ),
    ]));
    const taskIds: string[] = [];
    const activations: ManagerJiraActivation[] = [];
    const createdTasks: WorkItemState[] = [];
    for (const coordinate of coordinates) {
      const dependencyWorkItemIds = [...(coordinate.feature.dependsOn ?? []).map(
        (dependencyRef) => {
          const dependencyId = taskWorkItemIds.get(dependencyRef);
          if (dependencyId === undefined) {
            throw new Error("MANAGER_JIRA_DEPENDENCY_MISSING");
          }
          return dependencyId;
        },
      ), ...(coordinate.feature.taskDependencyWorkItemIds ?? [])];
      const exactPlanTask = planVersion.content.tasks.find(
        ({ taskId }) => taskId === coordinate.planTaskId,
      );
      if (exactPlanTask === undefined) {
        throw new Error("MANAGER_JIRA_PLAN_TASK_MISSING");
      }
      const created = await this.#createPlanTask({
        tenantId: input.tenantId,
        projectId: input.projectId,
        sourceMessageId: input.sourceMessageId,
        managerId: input.managerId,
        planVersion,
        planTask: exactPlanTask,
        identityScopeId: coordinate.featureId,
        deferDependencyGit: input.executionPolicy === "orchestra-owner-submission-v1" &&
          input.humanDirection === undefined && coordinate.feature.reviewTask === undefined &&
          coordinate.feature.git !== undefined && needsDependencyGitBinding(coordinate.feature.git) &&
          (coordinate.feature.taskDependencyWorkItemIds?.length ?? 0) > 0,
        ...(input.humanDirection === undefined ? {} : { humanDirection: input.humanDirection }),
        task: {
          clientRef: coordinate.planTaskId,
          ...(input.replaces === undefined ? {} : { replaces: input.replaces }),
          agentId: coordinate.feature.agentId,
          taskAction: coordinate.feature.action,
          ...(coordinate.feature.designSkill === undefined ? {} : { designSkill: coordinate.feature.designSkill }),
          ...(coordinate.feature.helperProfileIds === undefined ? {} : { helperProfileIds: [...coordinate.feature.helperProfileIds] }),
          ...(coordinate.feature.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(coordinate.feature.reviewedAssets) }),
          ...(coordinate.feature.artifactPolicy === undefined
            ? {}
            : { artifactPolicy: coordinate.feature.artifactPolicy }),
          ...(coordinate.feature.previewOperationBudget === undefined
            ? {}
            : {
                previewOperationBudget:
                  coordinate.feature.previewOperationBudget,
              }),
          ...(coordinate.feature.git === undefined ? {} : { git: structuredClone(coordinate.feature.git) }),
          ...(coordinate.feature.githubOperations === undefined ? {} : { githubOperations: structuredClone(coordinate.feature.githubOperations) }),
          ...(coordinate.feature.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(coordinate.feature.gitUpstreamRefresh) }),
          ...(coordinate.feature.remoteExecution === undefined
            ? {}
            : {
                remoteExecution: structuredClone(
                  coordinate.feature.remoteExecution,
                ),
              }),
          ...(coordinate.feature.deliberation === undefined
            ? {}
            : { deliberation: structuredClone(coordinate.feature.deliberation) }),
          ...(coordinate.feature.research === undefined ? {} : { research: structuredClone(coordinate.feature.research) }),
          title: coordinate.feature.title,
          description: coordinate.feature.description,
          kind: coordinate.feature.kind,
          priority: "P1",
          acceptanceCriteria: coordinate.feature.acceptanceCriteria,
          evidenceRequirements: coordinate.feature.evidenceRequirements,
          stopCondition: coordinate.feature.stopCondition,
          ...(coordinate.feature.reviewTask === undefined
            ? {}
            : { reviewTask: structuredClone(coordinate.feature.reviewTask) }),
          dependencyWorkItemIds,
          ...(coordinate.feature.attachmentIds === undefined
            ? {}
            : { attachmentIds: coordinate.feature.attachmentIds }),
        },
        authority,
        attachments,
      });
      createdTasks.push(created.state);
      taskIds.push(created.state.id);
      if (created.activation !== undefined) {
        activations.push(created.activation);
      }
      await this.#dependencies.hierarchyJournal.recordStep(
        commandId,
        `work-item:${created.state.id}`,
        journalAuthority,
      );
    }

    await this.#dependencies.hierarchyJournal.complete(commandId, journalAuthority);

    return {
      sourceMessageId: input.sourceMessageId,
      reply: input.decision.reply,
      journeyId,
      requestId: commandId,
      taskIds,
      activations: input.humanDirection ? activations : await rankedStarts(activations, createdTasks, this.#dependencies.projectWork),
    };
  }

  /** Validate ordered assignments, attachments and review authority, returning failures tied to the offending client reference. */
  async #validateDelegation(features: readonly ManagerFeatureAssignment[],
    attachments: ReadonlyMap<string, ProjectInputAttachmentReference>, projectId: string,
    authority: WorkItemCommandAuthority): Promise<void> {
    try { orderAssignments(features); }
    catch (error) { throw delegationFailure(error); }
    for (const feature of features) {
      try {
        validateDelegatedContract(feature);
        resolveAttachments(feature.attachmentIds, attachments);
        await this.#validateReviewTaskCreation(feature.reviewTask, feature.kind, feature.agentId,
          projectId, authority, feature.taskDependencyWorkItemIds);
      } catch (error) { throw delegationFailure(error, feature.clientRef); }
    }
  }

  /** Require external dependencies to be existing project Tasks; new same-decision dependencies must use authored local references. */
  async #validateProjectWorkTaskDependencies(
    input: Pick<PersistedManagerHierarchyCommand, "tenantId" | "projectId" | "sourceMessageId" | "decision">,
    authority: WorkItemCommandAuthority,
  ): Promise<void> {
    const newTaskIds = new Set(input.decision.features.map((feature) =>
      this.#managerTaskWorkItemId(
        input.tenantId, input.projectId,
        `feature:${this.#uuid("feature", input.tenantId, input.projectId, input.sourceMessageId, feature.clientRef)}`,
        input.sourceMessageId,
        `plan-task:${this.#uuid("plan-task", input.tenantId, input.projectId, input.sourceMessageId, feature.clientRef)}`,
      )));
    for (const feature of input.decision.features) {
      const taskIds = createFeatureDependencyIds(feature.taskDependencyWorkItemIds);
      const localRefs = createFeatureDependencyIds(feature.dependsOn);
      if (taskIds.length + localRefs.length > 32 ||
        (feature.deliberation?.chatroom !== undefined && taskIds.length > 0)) {
        throw new Error("MANAGER_JIRA_DEPENDENCY_INVALID");
      }
      for (const id of taskIds) {
        // References within this decision use dependsOn; no self/cyclic future IDs.
        if (newTaskIds.has(id)) throw new Error("MANAGER_JIRA_DEPENDENCY_INVALID");
        const task = await this.#dependencies.workItems.read(id, authority);
        if (task === undefined || task.projectId !== input.projectId ||
          task.kind === "epic" || task.kind === "feature") {
          throw new Error("MANAGER_JIRA_DEPENDENCY_INVALID");
        }
      }
    }
  }

  /** Create or recover the exact authored plan Task (ADR-270: flat, no parent), attach its dependencies and prepare activation only when all required work is closed. */
  async #createPlanTask(input: {
    readonly humanDirection?: HumanTaskDirection;
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly managerId: string;
    readonly planVersion: PlanVersionRecord;
    readonly planTask: PlanVersionRecord["content"]["tasks"][number];
    /** The plan coordinate that keeps this Task's identity stable across replay; never a record. */
    readonly identityScopeId: string;
    /** The settlement pass binds prior commits before opening this request's checkout. */
    readonly deferDependencyGit?: boolean;
    readonly task: PlanTaskSpec;
    readonly authority: WorkItemCommandAuthority;
    readonly attachments: ReadonlyMap<string, ProjectInputAttachmentReference>;
  }): Promise<{
    readonly state: WorkItemState;
    readonly activation?: ManagerJiraActivation;
  }> {
    if (input.humanDirection !== undefined && (input.authority.actor.kind !== "user" ||
      input.authority.actor.id !== input.humanDirection.actorId)) throw new Error("HUMAN_COMMAND_AUTHORITY_INVALID");
    resolveAttachments(input.task.attachmentIds, input.attachments);
    await this.#validateReviewTaskCreation(
      input.task.reviewTask,
      input.task.kind,
      input.task.agentId,
      input.projectId,
      input.authority,
      input.task.dependencyWorkItemIds,
    );
    for (const dependencyId of input.task.dependencyWorkItemIds ?? []) {
      const dependency = await this.#dependencies.workItems.read(
        dependencyId,
        input.authority,
      );
      if (dependency === undefined || dependency.projectId !== input.projectId) {
        throw new Error("MANAGER_JIRA_DEPENDENCY_INVALID");
      }
    }
    const journeyId = this.#journeyId(
      input.tenantId,
      input.projectId,
      input.sourceMessageId,
    );
    const taskUuid = this.#managerTaskUuid(
      input.tenantId,
      input.projectId,
      input.identityScopeId,
      input.sourceMessageId,
      input.task.clientRef,
    );
    const taskId = `task:${taskUuid}`;
    const planTask = input.planTask;
    if (
      planTask.featureId !== input.identityScopeId ||
      planTask.kind !== input.task.kind ||
      (planTask.assignedAgentId !== input.task.agentId && planTask.assignedAgentId !== subagentProfileId(input.task.agentId)) ||
      planTask.action !== input.task.taskAction ||
      planTask.designSkill !== input.task.designSkill ||
      JSON.stringify(planTask.helperProfileIds) !== JSON.stringify(input.task.helperProfileIds) ||
      JSON.stringify(planTask.reviewedAssets) !== JSON.stringify(input.task.reviewedAssets) ||
      planTask.artifactPolicy !== input.task.artifactPolicy ||
      planTask.previewOperationBudget !== input.task.previewOperationBudget ||
      JSON.stringify(planTask.git) !== JSON.stringify(input.task.git) ||
      JSON.stringify(planTask.githubOperations) !== JSON.stringify(input.task.githubOperations) ||
      JSON.stringify(parseTaskGitUpstreamRefresh(planTask.gitUpstreamRefresh, planTask.action, planTask.git, planTask.remoteExecution)) !==
        JSON.stringify(parseTaskGitUpstreamRefresh(input.task.gitUpstreamRefresh, input.task.taskAction, input.task.git, input.task.remoteExecution)) ||
      JSON.stringify(planTask.remoteExecution) !== JSON.stringify(input.task.remoteExecution) ||
      JSON.stringify(planTask.deliberation) !== JSON.stringify(input.task.deliberation) ||
      JSON.stringify(planTask.reviewTask) !== JSON.stringify(input.task.reviewTask) ||
      JSON.stringify(planTask.acceptanceCriteria) !== JSON.stringify(input.task.acceptanceCriteria) ||
      JSON.stringify(planTask.evidenceRequirements) !== JSON.stringify(input.task.evidenceRequirements) ||
      planTask.stopCondition !== input.task.stopCondition
    ) {
      throw new Error("MANAGER_JIRA_PLAN_TASK_SCOPE_CONFLICT");
    }
    const taskPlanBinding = planTaskBinding(input.planVersion, planTask);
    const executionContract: NonNullable<WorkItemState["executionContract"]> = {
      action: input.task.taskAction,
      ...(input.humanDirection === undefined ? {} : { humanDirection: structuredClone(input.humanDirection) }),
      ...(input.task.designSkill === undefined ? {} : { designSkill: input.task.designSkill }),
      ...(input.task.helperProfileIds === undefined ? {} : { helperProfileIds: [...input.task.helperProfileIds] }),
      ...(input.task.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(input.task.reviewedAssets) }),
      ...(input.task.artifactPolicy === undefined ? {} : { artifactPolicy: input.task.artifactPolicy }),
      ...(input.task.previewOperationBudget === undefined ? {} : { previewOperationBudget: input.task.previewOperationBudget }),
      ...(input.task.git === undefined ? {} : { git: structuredClone(input.task.git) }),
      ...(input.task.githubOperations === undefined ? {} : { githubOperations: structuredClone(input.task.githubOperations) }),
      ...(input.task.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(input.task.gitUpstreamRefresh) }),
      ...(input.task.remoteExecution === undefined ? {} : { remoteExecution: structuredClone(input.task.remoteExecution) }),
      ...(input.task.deliberation === undefined ? {} : { deliberation: structuredClone(input.task.deliberation) }),
      ...(input.task.research === undefined ? {} : { research: structuredClone(input.task.research) }),
      acceptanceCriteria: input.task.acceptanceCriteria,
      evidenceRequirements: input.task.evidenceRequirements,
      stopCondition: input.task.stopCondition,
      ...(input.task.reviewTask === undefined ? {} : { reviewTask: structuredClone(input.task.reviewTask) }),
    };
    let state = await this.#dependencies.workItems.read(taskId, input.authority);
    if (state === undefined) {
      state = (
        await this.#dependencies.workItems.create(
          {
            expectedVersion: 0,
            idempotencyKey: `manager-jira:${taskUuid}:create`,
            idempotencyFingerprint: this.#dependencies.digest(
              JSON.stringify(["manager-plan-task-v1", input.task]),
            ),
            input: {
              id: taskId,
              key: `TASK-${taskUuid.slice(0, 8).toUpperCase()}`,
              titleRef: `title:${input.task.title}`,
              descriptionRef: `description:${input.task.description}`,
              kind: input.task.kind,
              priority: input.task.priority,
              readyPolicyVersionId: "ready:manager-corrective-task-v1",
              donePolicyVersionId: "done:agent-owned-task-v1",
              originRef: `manager-corrective:${taskUuid}`,
              planTask: taskPlanBinding,
              executionContract,
            },
          },
          input.authority,
        )
      ).requestedState;
    } else if (
      state.parentId !== undefined ||
      state.kind !== input.task.kind ||
      state.priority !== input.task.priority ||
      state.titleRef !== `title:${input.task.title}` ||
      state.descriptionRef !== `description:${input.task.description}` ||
      JSON.stringify(state.planTask) !== JSON.stringify(taskPlanBinding) ||
      JSON.stringify(state.executionContract) !== JSON.stringify(executionContract)
    ) {
      throw new Error("MANAGER_JIRA_TASK_SCOPE_CONFLICT");
    }
    const dependencies: WorkItemState[] = [];
    for (const dependencyId of input.task.dependencyWorkItemIds ?? []) {
      const dependency = await this.#dependencies.workItems.read(
        dependencyId,
        input.authority,
      );
      if (dependency === undefined) {
        throw new Error("MANAGER_JIRA_DEPENDENCY_INVALID");
      }
      dependencies.push(dependency);
      if (!state.links.some(({ kind, targetId }) =>
        kind === "depends_on" && targetId === dependency.id
      )) {
        const linked = await this.#dependencies.workItems.link(
          {
            workItemId: state.id,
            expectedVersion: state.version,
            idempotencyKey:
              `manager-task:${taskUuid}:depends-on:${dependency.id}`,
            idempotencyFingerprint:
              `${state.id}:depends-on:${dependency.id}:manager-task-v1`,
            relationship: {
              kind: "depends_on",
              sourceId: state.id,
              targetId: dependency.id,
              hard: true,
            },
          },
          input.authority,
        );
        requireCommitted(linked.append.status);
        state = linked.requestedState;
      }
    }
    // Link the authored replacement before any activation can be prepared.
    // The original remains a cancelled historical Task, never an accepted result.
    if (input.task.replaces !== undefined && !state.links.some(link => link.kind === "supersedes" &&
        link.targetId === input.task.replaces!.workItemId)) {
      const linked = await this.#dependencies.workItems.link({ workItemId: state.id, expectedVersion: state.version,
        idempotencyKey: `manager-task:${taskUuid}:supersedes`,
        idempotencyFingerprint: JSON.stringify([state.id, input.task.replaces]),
        relationship: { kind: "supersedes", sourceId: state.id, targetId: input.task.replaces.workItemId, hard: false } }, input.authority);
      requireCommitted(linked.append.status);
      state = linked.requestedState;
    }
    const startImmediately = !input.deferDependencyGit && dependencies.every(completedTaskDependency);
    state = await this.#activateState(
      state,
      input.task.agentId,
      input.authority,
      `manager-task:${taskUuid}`,
      startImmediately,
    );
    if (!startImmediately) return { state };
    return {
      state,
      activation: this.#activation({
        authority: input.authority,
        tenantId: input.tenantId,
        projectId: input.projectId,
        managerId: input.managerId,
        journeyId,
        sourceMessageId: input.sourceMessageId,
        state,
        planVersion: input.planVersion,
        planTaskId: taskPlanBinding.taskId,
        targetAgentId: input.task.agentId,
        taskAction: input.task.taskAction,
        workKind: input.task.kind,
        acceptanceCriteria: input.task.acceptanceCriteria,
        evidenceRequirements: input.task.evidenceRequirements,
        stopCondition: input.task.stopCondition,
        dependencyWorkItemIds: input.task.dependencyWorkItemIds ?? [],
        attachments: resolveAttachments(
          input.task.attachmentIds,
          input.attachments,
        ),
      }),
    };
  }

  /** Start the exact claimed assignment after matching its authored dependencies and requiring their closure, then bind the dispatch to the stored contract. */
  async startAssignedFeature(input: {
    readonly humanDirection?: HumanTaskDirection;
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly managerId: string;
    readonly state: WorkItemState;
    readonly action: ManagerStartAction;
    readonly authority: WorkItemCommandAuthority;
    /** ADR-291: a dependency that submitted a shared-checkout result awaiting batched review may also count. */
    readonly dependencyReady?: (dependency: WorkItemState, dependent: WorkItemState) => boolean;
  }): Promise<{
    readonly state: WorkItemState;
    readonly activation: ManagerJiraActivation;
  }> {
    const activeOwner = input.state.assignments.findLast(({ active }) => active)
      ?.owner.id;
    const authoredDependencyIds = input.state.links
      .filter((link) => link.kind === "depends_on" && link.hard)
      .map(({ targetId }) => targetId)
      .sort();
    const commandedDependencyIds = [...input.action.dependencyWorkItemIds]
      .sort();
    if (
      input.state.projectId !== input.projectId ||
      input.state.version !== input.action.expectedVersion ||
      input.state.kind === "epic" ||
      input.state.lifecycle !== "CLAIMED" ||
      input.state.planTask === undefined ||
      (input.state.planTask.workKind !== undefined &&
        input.state.planTask.workKind !== input.action.kind) ||
      JSON.stringify(authoredDependencyIds) !==
        JSON.stringify(commandedDependencyIds) ||
      activeOwner !== input.action.agentId
    ) {
      throw new Error("MANAGER_JIRA_START_NOT_DISPATCHABLE");
    }
    for (const dependencyId of input.action.dependencyWorkItemIds) {
      const dependency = await this.#dependencies.workItems.read(
        dependencyId,
        input.authority,
      );
      if (
        dependency === undefined ||
        dependency.projectId !== input.projectId ||
        dependency.id === input.state.id ||
        !(input.dependencyReady?.(dependency, input.state) ?? completedTaskDependency(dependency))
      ) {
        throw new Error("MANAGER_JIRA_START_DEPENDENCY_OPEN");
      }
    }
    await this.#validateReviewTaskCreation(
      input.state.executionContract?.reviewTask,
      input.action.kind,
      input.action.agentId,
      input.projectId,
      input.authority,
      input.action.dependencyWorkItemIds,
    );
    const startUuid = this.#uuid(
      "manager-start",
      input.tenantId,
      input.projectId,
      input.state.id,
      input.sourceMessageId,
      input.action.clientRef,
    );
    const state = await this.#activateState(
      input.state,
      input.action.agentId,
      input.authority,
      `manager-start:${startUuid}`,
      true,
      {
        action: input.action.taskAction,
        ...((input.humanDirection ?? input.state.executionContract?.humanDirection) === undefined ? {} : { humanDirection: input.humanDirection ?? input.state.executionContract!.humanDirection! }),
        ...(input.state.executionContract?.designSkill === undefined ? {} : { designSkill: input.state.executionContract.designSkill }),
        ...(input.state.executionContract?.helperProfileIds === undefined ? {} : { helperProfileIds: [...input.state.executionContract.helperProfileIds] }),
        ...(input.state.executionContract?.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(input.state.executionContract.reviewedAssets) }),
        ...(input.action.artifactPolicy === undefined
          ? {}
          : { artifactPolicy: input.action.artifactPolicy }),
        ...(input.action.previewOperationBudget === undefined
          ? {}
          : { previewOperationBudget: input.action.previewOperationBudget }),
        ...(input.action.git === undefined ? {} : { git: structuredClone(input.action.git) }),
        ...(input.action.githubOperations === undefined ? {} : { githubOperations: structuredClone(input.action.githubOperations) }),
        ...(input.action.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(input.action.gitUpstreamRefresh) }),
        ...(input.action.remoteExecution === undefined
          ? {}
          : {
              remoteExecution: structuredClone(input.action.remoteExecution),
            }),
        acceptanceCriteria: input.action.acceptanceCriteria,
        evidenceRequirements: input.action.evidenceRequirements,
        stopCondition: input.action.stopCondition,
        ...(input.state.executionContract?.reviewTask === undefined
          ? {}
          : {
              reviewTask: structuredClone(
                input.state.executionContract.reviewTask,
              ),
            }),
      },
    );
    const journeyId = this.#journeyIdForState(
      input.tenantId,
      input.projectId,
      input.state,
      input.sourceMessageId,
    );
    const planVersion = rehydrateBoundPlanVersion(
      state,
      state.planTask!,
      input.managerId,
      this.#dependencies.now(),
    );
    return {
      state,
      activation: this.#activation({
        authority: input.authority,
        tenantId: input.tenantId,
        projectId: input.projectId,
        managerId: input.managerId,
        journeyId,
        sourceMessageId: input.sourceMessageId,
        state,
        planVersion,
        planTaskId: state.planTask!.taskId,
        targetAgentId: input.action.agentId,
        taskAction: input.action.taskAction,
        workKind: input.action.kind,
        acceptanceCriteria: input.action.acceptanceCriteria,
        evidenceRequirements: input.action.evidenceRequirements,
        stopCondition: input.action.stopCondition,
        dependencyWorkItemIds: input.action.dependencyWorkItemIds,
        attachments: [],
      }),
    };
  }

  /** Prepare an activation for an already handed-over active Task; claimed or reviewing work changes ownership without starting execution. */
  async activationForHandover(input: {
    readonly authority: WorkItemCommandAuthority;
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly managerId: string;
    readonly state: WorkItemState;
    readonly targetAgentId: string;
    readonly taskAction: "work" | "publishPreview" | "verifyPreview";
    readonly kind: ManagerFeatureAssignment["kind"];
    readonly acceptanceCriteria: readonly string[];
    readonly evidenceRequirements: readonly string[];
    readonly stopCondition: string;
  }): Promise<ManagerJiraActivation | undefined> {
    if (
      input.state.planTask === undefined ||
      input.state.assignments.findLast(({ active }) => active)?.owner.id !==
        input.targetAgentId ||
      (input.state.planTask.workKind !== undefined &&
        input.state.planTask.workKind !== input.kind)
    ) {
      throw new Error("MANAGER_JIRA_HANDOVER_NOT_DISPATCHABLE");
    }
    // CLAIMED Tasks have not passed their dependency gate yet and VERIFYING
    // Tasks are awaiting their Manager-authored lifecycle decision. Handover
    // changes exact ownership in both states, but only active implementation
    // work opens a runtime activation.
    if (input.state.lifecycle !== "IN_PROGRESS") return undefined;
    const journeyId = this.#journeyIdForState(
      input.tenantId,
      input.projectId,
      input.state,
      input.sourceMessageId,
    );
    const planVersion = rehydrateBoundPlanVersion(
      input.state,
      input.state.planTask,
      input.managerId,
      this.#dependencies.now(),
    );
    return this.#activation({
      authority: input.authority,
      tenantId: input.tenantId,
      projectId: input.projectId,
      managerId: input.managerId,
      journeyId,
      sourceMessageId: input.sourceMessageId,
      state: input.state,
      planVersion,
      planTaskId: input.state.planTask.taskId,
      targetAgentId: input.targetAgentId,
      taskAction: input.taskAction,
      workKind: input.kind,
      acceptanceCriteria: input.acceptanceCriteria,
      evidenceRequirements: input.evidenceRequirements,
      stopCondition: input.stopCondition,
      dependencyWorkItemIds: input.state.links.filter(link => link.kind === "depends_on" && link.hard && link.sourceId === input.state.id)
        .map(link => link.targetId),
      attachments: [],
    });
  }

  /** Rebind any consolidated-review subject at dispatch, assign the exact selected agent and invoke execution after the caller’s pre-execution hook. */
  async activate(activation: ManagerJiraActivation, beforeExecution?: (attemptId?: string) => Promise<void>): Promise<void> {
    const assignmentStartedAt = Date.parse(this.#dependencies.now());
    const dispatch = activation.dispatch;
    const generation = activation.taskContext.assignmentGeneration;
    const preparation = { ...dispatch, ...(generation === undefined ? {} : { assignmentGeneration: generation }) };
    const review = dispatch.managerTask.reviewTask;
    let reviewSubject: Parameters<ManagedWorkExecutorPort["assign"]>[0]["reviewSubject"];
    if (review?.kind === "consolidatedReview") {
      // REQ-111: creation-time validation is not a dispatch-time artifact binding.
      // Never let provider prose or the current output pointer select this subject.
      const timing = taskWorkspacePreparationTiming(this.#dependencies.diagnostics, this.#dependencies.now, preparation);
      reviewSubject = await timing.step("reviewSubject", async () => {
        const subject = await this.#dependencies.workItems.read(review.subjectWorkItemId, activation.authority);
        const owner = subject?.assignments.findLast(({ active }) => active)?.owner;
        if (subject === undefined || subject.projectId !== dispatch.projectId ||
            subject.version !== review.subjectVersion || owner?.kind !== "agent" ||
            owner.id === dispatch.targetAgentId) throw new Error("MANAGER_JIRA_REVIEW_SUBJECT_INVALID");
        return { workItemId: subject.id, version: subject.version,
          artifactRefs: [...(subject.submissions.at(-1)?.artifactRefs ?? [])] };
      });
    }
    const assignment = await this.#dependencies.executor.assign(
      { ...preparation, ...(reviewSubject === undefined ? {} : { reviewSubject }) },
    );
    if (assignment.agentId !== activation.dispatch.targetAgentId) {
      throw new Error("MANAGER_JIRA_ASSIGNMENT_CHANGED");
    }
    const assignmentDeliveredAt = Date.parse(this.#dependencies.now());
    const coordinates = {
      operationId: activation.dispatch.workItemId,
      correlationId: activation.taskContext.scope.journeyId,
      projectId: activation.dispatch.projectId,
      workItemId: activation.dispatch.workItemId,
      attemptId: assignment.attemptId,
      ...(activation.taskContext.assignmentGeneration === undefined ? {} : {
        assignmentGeneration: String(activation.taskContext.assignmentGeneration),
      }),
    };
    void this.#record({
      ...coordinates,
      severity: "info", code: "MANAGER_JIRA_ASSIGNMENT_DELIVERED", subsystem: "ledger", stage: "executionDispatch",
      durationMs: Math.max(0, assignmentDeliveredAt - assignmentStartedAt),
    }).catch(() => undefined);
    await beforeExecution?.(assignment.attemptId);
    await this.#dependencies.executor.execute({
      ...activation.dispatch,
      assignment,
      taskContext: activation.taskContext,
      assignmentDeliveredAtMs: assignmentDeliveredAt,
    });
  }

  /** Require valid review subject/finding versions and independent actors; reject dependencies that would invalidate the review binding before execution. */
  async #validateReviewTaskCreation(
    contract: ReviewTaskContract | undefined,
    taskKind: ManagerFeatureAssignment["kind"],
    targetAgentId: string,
    projectId: string,
    authority: WorkItemCommandAuthority,
    dependencyWorkItemIds: readonly string[] = [],
  ): Promise<void> {
    if (contract === undefined) return;
    if (
      (contract.kind === "consolidatedReview" ||
        contract.kind === "focusedRecheck") &&
      taskKind !== "review"
    ) {
      throw new Error("MANAGER_JIRA_REVIEW_TASK_KIND_INVALID");
    }
    if (contract.kind === "consolidatedReview") {
      const subject = await this.#dependencies.workItems.read(
        contract.subjectWorkItemId,
        authority,
      );
      const subjectOwner = subject?.assignments.findLast(({ active }) => active)?.owner;
      if (
        subject === undefined ||
        subject.projectId !== projectId ||
        subject.version !== contract.subjectVersion ||
        subjectOwner?.kind !== "agent" ||
        subagentProfileId(subjectOwner.id) === subagentProfileId(targetAgentId)
      ) {
        throw new Error("MANAGER_JIRA_REVIEW_SUBJECT_INVALID");
      }
      // Closing a hard prerequisite changes its version. Such a review could
      // never submit against this binding; return the conflict before writing
      // a Task, without closing the subject or predicting its future version.
      if (
        dependencyWorkItemIds.includes(subject.id) &&
        subject.lifecycle !== "CLOSED"
      ) {
        throw new Error("MANAGER_JIRA_REVIEW_DEPENDENCY_OPEN");
      }
      return;
    }
    const review = await this.#dependencies.workItems.read(
      contract.reviewWorkItemId,
      authority,
    );
    if (review === undefined || review.projectId !== projectId) {
      throw new Error("MANAGER_JIRA_REVIEW_SOURCE_INVALID");
    }
    const sources = [review];
    if (contract.kind === "focusedRecheck") {
      const fix = await this.#dependencies.workItems.read(
        contract.fixWorkItemId,
        authority,
      );
      if (fix === undefined || fix.projectId !== projectId) {
        throw new Error("MANAGER_JIRA_REVIEW_FIX_SOURCE_INVALID");
      }
      sources.push(fix);
    }
    const findings = projectTaskReviewFindings(sources);
    for (const reference of contract.findings) {
      const finding = findings.find(({ findingId }) =>
        findingId === reference.findingId
      );
      if (
        finding === undefined ||
        finding.sourceReviewWorkItemId !== contract.reviewWorkItemId ||
        finding.generation !== reference.expectedGeneration
      ) {
        throw new Error("MANAGER_JIRA_REVIEW_FINDING_STALE");
      }
      if (contract.kind === "findingFix") {
        if (finding.lifecycle === "resolved" || finding.author.id === targetAgentId) {
          throw new Error("MANAGER_JIRA_REVIEW_FIX_OWNER_INVALID");
        }
      } else if (
        finding.lifecycle !== "fixProposed" ||
        finding.fix?.workItemId !== contract.fixWorkItemId ||
        finding.fix.proposedBy.id === targetAgentId
      ) {
        throw new Error("MANAGER_JIRA_REVIEW_RECHECK_OWNER_INVALID");
      }
    }
  }

  /** Resume ready/assign/start steps from current state and require the resulting owner and lifecycle to match the authored activation. */
  async #activateState(
    initial: WorkItemState,
    targetOwnerId: string,
    authority: WorkItemCommandAuthority,
    idempotencyPrefix: string,
    startImmediately: boolean,
    executionContract?: WorkItemState["executionContract"],
  ): Promise<WorkItemState> {
    let state = initial;
    if (state.lifecycle === "BACKLOG") {
      state = await this.#step("ready", state, authority, idempotencyPrefix, {});
    }
    if (state.lifecycle === "READY") {
      state = await this.#step("assign", state, authority, idempotencyPrefix, {
        targetOwner: { kind: "agent", id: targetOwnerId },
        responsibilityAssignmentId:
          `responsibility:${state.id}:${targetOwnerId}`,
      });
    }
    if (startImmediately && state.lifecycle === "CLAIMED") {
      state = await this.#step("start", state, authority, idempotencyPrefix, {
        assignmentGeneration: state.assignmentGeneration,
        ...(executionContract === undefined ? {} : { executionContract }),
      });
    }
    if (
      state.lifecycle !== (startImmediately ? "IN_PROGRESS" : "CLAIMED") ||
      state.assignments.findLast(({ active }) => active)?.owner.id !==
        targetOwnerId
    ) {
      throw new Error("MANAGER_JIRA_ITEM_NOT_ASSIGNED");
    }
    return state;
  }

  /** Commit one version-bound lifecycle command and refuse to advance from an uncommitted result. */
  async #step(
    method: "ready" | "assign" | "start",
    state: WorkItemState,
    authority: WorkItemCommandAuthority,
    idempotencyPrefix: string,
    extra: Record<string, unknown>,
  ): Promise<WorkItemState> {
    const operation = this.#dependencies.workItems[method] as (
      value: never,
      commandAuthority: WorkItemCommandAuthority,
    ) => Promise<{
      readonly append: { readonly status: string };
      readonly requestedState: WorkItemState;
    }>;
    const result = await operation.call(
      this.#dependencies.workItems,
      {
        workItemId: state.id,
        expectedVersion: state.version,
        idempotencyKey: `${idempotencyPrefix}:${method}:${state.version}`,
        idempotencyFingerprint:
          `${state.id}:${method}:${state.version}:manager-command-v1`,
        ...extra,
      } as never,
      authority,
    );
    requireCommitted(result.append.status);
    return result.requestedState;
  }

  /** Require canonical equality with the persisted execution contract before constructing addressed dispatch and bounded Task context. */
  #activation(input: {
    readonly authority: WorkItemCommandAuthority;
    readonly tenantId: string;
    readonly projectId: string;
    readonly managerId: string;
    readonly journeyId: string;
    readonly sourceMessageId: string;
    readonly state: WorkItemState;
    readonly planVersion: PlanVersionRecord;
    readonly planTaskId: string;
    readonly targetAgentId: string;
    readonly taskAction: "work" | "publishPreview" | "verifyPreview";
    readonly workKind: ManagerFeatureAssignment["kind"];
    readonly acceptanceCriteria: readonly string[];
    readonly evidenceRequirements: readonly string[];
    readonly stopCondition: string;
    readonly dependencyWorkItemIds: readonly string[];
    readonly attachments: readonly ProjectInputAttachmentReference[];
  }): ManagerJiraActivation {
    const executionContract = {
      action: input.taskAction,
      ...(input.state.executionContract?.humanDirection === undefined ? {} : { humanDirection: structuredClone(input.state.executionContract.humanDirection) }),
      ...(input.state.executionContract?.designSkill === undefined ? {} : { designSkill: input.state.executionContract.designSkill }),
      ...(input.state.executionContract?.helperProfileIds === undefined ? {} : { helperProfileIds: [...input.state.executionContract.helperProfileIds] }),
      ...(input.state.executionContract?.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(input.state.executionContract.reviewedAssets) }),
      ...(input.state.executionContract?.artifactPolicy === undefined
        ? {}
        : {
            artifactPolicy: input.state.executionContract.artifactPolicy,
          }),
      ...(input.state.executionContract?.previewOperationBudget === undefined
        ? {}
        : {
            previewOperationBudget:
              input.state.executionContract.previewOperationBudget,
          }),
      ...(input.state.executionContract?.git === undefined ? {} : { git: structuredClone(input.state.executionContract.git) }),
      ...(input.state.executionContract?.githubOperations === undefined ? {} : { githubOperations: structuredClone(input.state.executionContract.githubOperations) }),
      ...(input.state.executionContract?.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(input.state.executionContract.gitUpstreamRefresh) }),
      ...(input.state.executionContract?.remoteExecution === undefined
        ? {}
        : {
            remoteExecution: structuredClone(
              input.state.executionContract.remoteExecution,
            ),
          }),
      ...(input.state.executionContract?.deliberation === undefined
        ? {}
        : {
            deliberation: structuredClone(
              input.state.executionContract.deliberation,
            ),
          }),
      ...(input.state.executionContract?.research === undefined ? {} : { research: structuredClone(input.state.executionContract.research) }),
      acceptanceCriteria: [...input.acceptanceCriteria],
      evidenceRequirements: [...input.evidenceRequirements],
      stopCondition: input.stopCondition,
      ...(input.state.executionContract?.reviewTask === undefined
        ? {}
        : {
            reviewTask: structuredClone(
              input.state.executionContract.reviewTask,
            ),
          }),
    } as const;
    // PM-124/125: persisted handover writers may order the same JSON fields differently.
    // Compare the whole contract without changing any value or array-order requirement.
    if (
      input.state.executionContract === undefined ||
      canonicalize(input.state.executionContract as unknown as CanonicalValue) !==
        canonicalize(executionContract as unknown as CanonicalValue)
    ) {
      throw new Error("MANAGER_JIRA_EXECUTION_CONTRACT_MISMATCH");
    }
    const managerTask = {
      assignedByAgentId: input.managerId,
      kind: input.workKind,
      summary: displayRef(input.state.titleRef),
      ...executionContract,
      ...(input.attachments.length === 0
        ? {}
        : { inputAttachments: structuredClone(input.attachments) }),
    } as const;
    return {
      authority: input.authority,
      dispatch: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        journeyId: input.journeyId,
        taskId: input.planTaskId,
        workKind: input.workKind,
        workItemId: input.state.id,
        planVersion: input.planVersion,
        targetAgentId: input.targetAgentId,
        managerTask,
      },
      taskContext: {
        workItemId: input.state.id,
        workItemKey: input.state.key,
        lifecycle: "IN_PROGRESS",
        workItemVersion: input.state.version,
        assignmentGeneration: input.state.assignmentGeneration,
        outcomeRef: input.state.descriptionRef,
        scope: {
          tenantId: input.tenantId,
          projectId: input.projectId,
          journeyId: input.journeyId,
          planVersionId: input.planVersion.id,
          taskId: input.planTaskId,
          workKind: input.workKind,
        },
        requirementRefs: [...(input.state.planTask?.requirementKeys ?? [])],
        acceptanceCriteriaRefs: [
          ...(input.state.planTask?.acceptanceCriterionKeys ?? []),
        ],
        dependencyWorkItemIds: [...input.dependencyWorkItemIds],
        decisionAndSourceRefs: [
          input.state.originRef,
          `manager-command:${input.sourceMessageId}`,
        ],
        expectedArtifactKinds:
          input.taskAction === "verifyPreview"
            ? ["previewEvidence", "verificationReport"]
            : ["result", "executionLog"],
        requiredCheckKeys: ["acceptance"],
        constraints: [
          executionContract.humanDirection === undefined ? "authority:manager-authored-jira-command" : "authority:human-authored-jira-command",
          `work-item-scope:${input.state.kind === "feature" ? "feature" : "task"}`,
          `work-item-kind:${input.state.kind}`,
          "routing:no-service-inference",
          executionContract.humanDirection === undefined ? "completion:recorded-policy" : "completion:on-validated-submission",
        ],
        escalationRef: `projectLead:${input.journeyId}`,
        executionContract: {
          action: managerTask.action,
          ...(executionContract.humanDirection === undefined ? {} : { humanDirection: structuredClone(executionContract.humanDirection) }),
          ...(executionContract.designSkill === undefined ? {} : { designSkill: executionContract.designSkill }),
          ...(executionContract.helperProfileIds === undefined ? {} : { helperProfileIds: [...executionContract.helperProfileIds] }),
          ...(executionContract.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(executionContract.reviewedAssets) }),
          ...(executionContract.artifactPolicy === undefined
            ? {}
            : { artifactPolicy: executionContract.artifactPolicy }),
          ...(executionContract.previewOperationBudget === undefined
            ? {}
            : {
                previewOperationBudget:
                  executionContract.previewOperationBudget,
              }),
          ...(executionContract.git === undefined ? {} : { git: structuredClone(executionContract.git) }),
          ...(executionContract.githubOperations === undefined ? {} : { githubOperations: structuredClone(executionContract.githubOperations) }),
          ...(executionContract.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(executionContract.gitUpstreamRefresh) }),
          ...(executionContract.remoteExecution === undefined
            ? {}
            : {
                remoteExecution: structuredClone(executionContract.remoteExecution),
              }),
          ...(executionContract.deliberation === undefined
            ? {}
            : { deliberation: structuredClone(executionContract.deliberation) }),
          ...(executionContract.research === undefined ? {} : { research: structuredClone(executionContract.research) }),
          acceptanceCriteria: [...managerTask.acceptanceCriteria],
          evidenceRequirements: [...managerTask.evidenceRequirements],
          stopCondition: managerTask.stopCondition,
          ...(executionContract.reviewTask === undefined
            ? {}
            : { reviewTask: structuredClone(executionContract.reviewTask) }),
        },
        executionContractAuthor: executionContract.humanDirection === undefined ? "projectManager" : "human",
        managerTask,
      },
    };
  }

  /** Build stable plan/requirement coordinates around the authored decision, retaining exact Task owners, contracts and dependency mappings. */
  #planVersion(
    input: {
      readonly humanDirection?: HumanTaskDirection;
      readonly tenantId: string;
      readonly projectId: string;
      readonly managerId: string;
      readonly decision: ManagerWorkDecision;
    },
    journeyId: string,
    iterationId: string,
    coordinates: readonly {
      readonly feature: ManagerFeatureAssignment;
      readonly featureId: string;
      readonly planTaskId: string;
      readonly planTaskKey: string;
    }[],
  ): PlanVersionRecord {
    const content = {
      objectiveRef: `manager-requirements:${journeyId}`,
      templateKind: "managerAuthored",
      templateVersion: "manager-authored-hierarchy-v2",
      milestones: [{
        milestoneId: iterationId,
        titleRef: `title:${input.decision.iteration.title}`,
        featureIds: [...new Set(coordinates.map(({ featureId }) => featureId))],
      }],
      features: coordinates.filter((item, index) => coordinates.findIndex(other => other.featureId === item.featureId) === index).map(({ feature, featureId }) => ({
        featureId,
        milestoneId: iterationId,
        titleRef: `title:${feature.title}`,
        descriptionRef: `description:${feature.description}`,
        assignedAgentId: feature.agentId,
        action: feature.action,
        ...(feature.designSkill === undefined ? {} : { designSkill: feature.designSkill }),
        ...(feature.helperProfileIds === undefined ? {} : { helperProfileIds: [...feature.helperProfileIds] }),
        ...(feature.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(feature.reviewedAssets) }),
        ...(feature.artifactPolicy === undefined
          ? {}
          : { artifactPolicy: feature.artifactPolicy }),
        ...(feature.previewOperationBudget === undefined
          ? {}
          : { previewOperationBudget: feature.previewOperationBudget }),
        ...(feature.git === undefined ? {} : { git: structuredClone(feature.git) }),
        ...(feature.githubOperations === undefined ? {} : { githubOperations: structuredClone(feature.githubOperations) }),
        ...(feature.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(feature.gitUpstreamRefresh) }),
        ...(feature.remoteExecution === undefined
          ? {}
          : { remoteExecution: structuredClone(feature.remoteExecution) }),
        ...(feature.deliberation === undefined
          ? {}
          : { deliberation: structuredClone(feature.deliberation) }),
        acceptanceCriteria: [...feature.acceptanceCriteria],
        evidenceRequirements: [...feature.evidenceRequirements],
        stopCondition: feature.stopCondition,
        ...(feature.reviewTask === undefined
          ? {}
          : { reviewTask: structuredClone(feature.reviewTask) }),
        taskIds: coordinates.filter(item => item.featureId === featureId).map(item => item.planTaskId),
        ...(feature.dependsOn === undefined
          ? {}
          : {
              dependsOnFeatureIds: feature.dependsOn.map((clientRef) => {
                const dependency = coordinates.find(
                  ({ feature: candidate }) => candidate.clientRef === clientRef,
                );
                if (dependency === undefined) {
                  throw new Error("MANAGER_JIRA_DEPENDENCY_MISSING");
                }
                return dependency.featureId;
              }).filter(id => id !== featureId),
            }),
        ...(feature.supersedesFeatureId === undefined
          ? {}
          : { supersedesFeatureId: feature.supersedesFeatureId }),
      })),
      tasks: coordinates.map(
        ({ feature, featureId, planTaskId, planTaskKey }) => ({
          taskId: planTaskId,
          taskKey: planTaskKey,
          taskHash: `sha256:${this.#dependencies.digest(JSON.stringify([
            journeyId,
            feature.clientRef,
            feature.description,
          ]))}`,
          milestoneId: iterationId,
          featureId,
          kind: feature.kind,
          action: feature.action,
          assignedAgentId: feature.agentId,
          ...(feature.dependsOn === undefined
            ? {}
            : {
                dependsOnTaskIds: feature.dependsOn.map((clientRef) => {
                  const dependency = coordinates.find(
                    ({ feature: candidate }) => candidate.clientRef === clientRef,
                  );
                  if (dependency === undefined) {
                    throw new Error("MANAGER_JIRA_DEPENDENCY_MISSING");
                  }
                  return dependency.planTaskId;
                }),
              }),
          ...(feature.designSkill === undefined ? {} : { designSkill: feature.designSkill }),
          ...(feature.helperProfileIds === undefined ? {} : { helperProfileIds: [...feature.helperProfileIds] }),
          ...(feature.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(feature.reviewedAssets) }),
          ...(feature.artifactPolicy === undefined
            ? {}
            : { artifactPolicy: feature.artifactPolicy }),
          ...(feature.previewOperationBudget === undefined
            ? {}
            : { previewOperationBudget: feature.previewOperationBudget }),
          ...(feature.git === undefined ? {} : { git: structuredClone(feature.git) }),
          ...(feature.githubOperations === undefined ? {} : { githubOperations: structuredClone(feature.githubOperations) }),
          ...(feature.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(feature.gitUpstreamRefresh) }),
          ...(feature.remoteExecution === undefined
            ? {}
            : { remoteExecution: structuredClone(feature.remoteExecution) }),
          ...(feature.deliberation === undefined
            ? {}
            : { deliberation: structuredClone(feature.deliberation) }),
          titleRef: `title:${feature.title}`,
          descriptionRef: `description:${feature.description}`,
          requirementKeys: [...feature.requirementRefs],
          acceptanceCriterionKeys: feature.acceptanceCriteria.map(
            (_criterion, index) => `MANAGER-AC-${index + 1}`,
          ),
          acceptanceCriteria: [...feature.acceptanceCriteria],
          evidenceRequirements: [...feature.evidenceRequirements],
          stopCondition: feature.stopCondition,
          ...(feature.reviewTask === undefined
            ? {}
            : { reviewTask: structuredClone(feature.reviewTask) }),
        }),
      ),
      assumptions: [...input.decision.requirements.assumptions],
      openQuestions: [...input.decision.requirements.openQuestions],
    } as const;
    const contentHash =
      `sha256:${this.#dependencies.digest(JSON.stringify(content))}`;
    return {
      id: `plan:${this.#uuid("plan", input.tenantId, input.projectId, journeyId)}`,
      ordinal: 1,
      contentHash,
      requirementSetBinding: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        requirementSetId: `requirements:${this.#uuid(
          "requirements",
          input.tenantId,
          input.projectId,
          journeyId,
        )}`,
        requirementSetVersionId: `requirements-version:${this.#uuid(
          "requirements-version",
          input.tenantId,
          input.projectId,
          journeyId,
        )}`,
        requirementSetOrdinal: 1,
        requirementSetContentHash: `sha256:${this.#dependencies.digest(
          JSON.stringify(input.decision.requirements),
        )}`,
      },
      content,
      authoredBy: input.humanDirection === undefined ? { kind: "agent", id: input.managerId } : { kind: "user", id: input.humanDirection.actorId },
      contextReceiptId: `context:${this.#uuid(
        "context-receipt",
        input.tenantId,
        input.projectId,
        journeyId,
      )}`,
      policyVersion: "policy:manager-authored-hierarchy-v2",
      proposedAt: this.#dependencies.now(),
    };
  }

  /** Derive the stable journey identity for a source message within its tenant/project. */
  #journeyId(
    tenantId: string,
    projectId: string,
    sourceMessageId: string,
  ): string {
    return `journey:${this.#uuid(
      "journey",
      tenantId,
      projectId,
      sourceMessageId,
    )}`;
  }

  /** Preserve a recorded hierarchy journey or derive continuity from the work origin before falling back to the new source message. */
  #journeyIdForState(
    tenantId: string,
    projectId: string,
    state: WorkItemState,
    sourceMessageId: string,
  ): string {
    const hierarchyPrefix = "manager-decision:";
    if (state.originRef.startsWith(hierarchyPrefix)) {
      const persistedJourneyId = state.originRef.slice(hierarchyPrefix.length);
      if (persistedJourneyId.startsWith("journey:")) return persistedJourneyId;
    }
    return state.originRef.startsWith("manager-")
      ? `journey:${this.#uuid(
          "work-item-origin",
          tenantId,
          projectId,
          state.originRef,
        )}`
      : this.#journeyId(tenantId, projectId, sourceMessageId);
  }

  /** Namespace the deterministic child Task identity used by materialization and dependency mapping. */
  #managerTaskWorkItemId(
    tenantId: string,
    projectId: string,
    identityScopeId: string,
    sourceMessageId: string,
    clientRef: string,
  ): string {
    return `task:${this.#managerTaskUuid(
      tenantId,
      projectId,
      identityScopeId,
      sourceMessageId,
      clientRef,
    )}`;
  }

  /** Bind Task identity to tenant, project, the plan's identity scope, source message and authored client reference. */
  #managerTaskUuid(
    tenantId: string,
    projectId: string,
    identityScopeId: string,
    sourceMessageId: string,
    clientRef: string,
  ): string {
    return this.#uuid(
      "manager-corrective-task",
      tenantId,
      projectId,
      identityScopeId,
      sourceMessageId,
      clientRef,
    );
  }

  /** Domain-separate deterministic IDs by coordinate kind and scope. */
  #uuid(kind: string, ...scope: readonly string[]): string {
    return this.#dependencies.uuid(
      JSON.stringify(["orchestra", kind, ...scope]),
    );
  }

  /** Carry authenticated command attribution into the hierarchy journal without granting new work-item permissions. */
  #journalAuthority(
    authority: WorkItemCommandAuthority,
  ): ManagerHierarchyCommandAuthority {
    return {
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      actor: authority.actor,
      correlationId: authority.correlationId,
      classification: authority.classification,
    };
  }

  /** Write optional bounded diagnostics without allowing telemetry failure to interrupt addressed execution. */
  async #record(
    event: Parameters<OperationalDiagnosticsPort["record"]>[0],
  ): Promise<void> {
    await this.#dependencies.diagnostics?.record(event).catch(() => undefined);
  }
}

/** Accept only bounded, unique portable dependency identifiers before resolving their work-item scope. */
function createFeatureDependencyIds(
  value: readonly string[] | undefined,
): readonly string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    value.some((id) => typeof id !== "string" || id.length > 512 ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id)) ||
    new Set(value).size !== value.length
  ) {
    throw new Error("MANAGER_JIRA_DEPENDENCY_INVALID");
  }
  return value;
}

/** Reuse the domain contract check before the first hierarchy write. */
function validateDelegatedContract(task: Partial<ManagerFeatureAssignment> & { readonly clientRef: string }): void {
  if (!validPreviewArtifactPolicy(task.action, task.artifactPolicy)) {
    throw new Error("MANAGER_JIRA_PREVIEW_ARTIFACT_POLICY_INVALID");
  }
  if (!task.kind || !WORK_ITEM_KINDS.includes(task.kind) ||
    !task.acceptanceCriteria || !task.evidenceRequirements || !task.stopCondition || !task.action) {
    throw new Error("MANAGER_JIRA_TASK_CONTRACT_INVALID");
  }
  validateWorkItemExecutionContract({
    action: task.action,
    ...(task.designSkill === undefined ? {} : { designSkill: task.designSkill }),
    ...(task.helperProfileIds === undefined ? {} : { helperProfileIds: task.helperProfileIds }),
    ...(task.reviewedAssets === undefined ? {} : { reviewedAssets: task.reviewedAssets }),
    ...(task.artifactPolicy === undefined ? {} : { artifactPolicy: task.artifactPolicy }),
    ...(task.previewOperationBudget === undefined ? {} : { previewOperationBudget: task.previewOperationBudget }),
    ...(task.git === undefined ? {} : { git: task.git }),
    ...(task.githubOperations === undefined ? {} : { githubOperations: task.githubOperations }),
    ...(task.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: task.gitUpstreamRefresh }),
    ...(task.remoteExecution === undefined ? {} : { remoteExecution: task.remoteExecution }),
    ...(task.deliberation === undefined ? {} : { deliberation: task.deliberation }),
    ...(task.research === undefined ? {} : { research: task.research }),
    ...(task.reviewTask === undefined ? {} : { reviewTask: task.reviewTask }),
    acceptanceCriteria: task.acceptanceCriteria, evidenceRequirements: task.evidenceRequirements,
    stopCondition: task.stopCondition,
  });
}

/** Classify known contract/input failures for typed rejection while preserving storage/runtime errors for their recovery handling. */
function delegationFailure(error: unknown, taskRef?: string): unknown {
  const contractError = error instanceof WorkItemInvariantError || error instanceof TaskReviewInvariantError;
  const reason = error instanceof Error && /^(MANAGER_JIRA_|GITHUB_TASK_GRANT_)[A-Z0-9_]+$/u.test(error.message)
    ? error.message : contractError ? "MANAGER_JIRA_TASK_CONTRACT_INVALID" : undefined;
  // Storage/runtime failures remain retryable; never cache them as invalid input.
  if (reason === undefined) return error;
  return Object.assign(new Error(reason, { cause: error }), { orchestraReasonCode: reason, statusCode: 400,
    ...(taskRef === undefined ? {} : { taskRef }) });
}

/** Topologically order authored local dependency references, rejecting empty/duplicate assignments, missing targets and cycles. */
function orderAssignments(
  assignments: readonly ManagerFeatureAssignment[],
): readonly ManagerFeatureAssignment[] {
  // Shared with request reads, which map each PLAN-n Task back to its assignment (ADR-311).
  return orderDelegatedAssignments(assignments);
}

/** Topologically order accepted-plan Tasks and reject missing dependency targets or cycles. */
function orderPlanTasks(
  tasks: readonly PlanVersionRecord["content"]["tasks"][number][],
): readonly PlanVersionRecord["content"]["tasks"][number][] {
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: PlanVersionRecord["content"]["tasks"][number][] = [];

  const visit = (taskId: string): void => {
    if (visited.has(taskId)) return;
    if (visiting.has(taskId)) {
      throw new Error("MANAGER_ACCEPTED_PLAN_TASK_DEPENDENCY_CYCLE");
    }
    const task = byId.get(taskId);
    if (task === undefined) {
      throw new Error("MANAGER_ACCEPTED_PLAN_TASK_DEPENDENCY_INVALID");
    }
    visiting.add(taskId);
    for (const dependencyId of task.dependsOnTaskIds ?? []) {
      visit(dependencyId);
    }
    visiting.delete(taskId);
    visited.add(taskId);
    ordered.push(task);
  };
  for (const task of tasks) visit(task.taskId);
  return ordered;
}

/** Copy only attachments already admitted into the command context; missing identifiers reject delegation. */
function resolveAttachments(
  attachmentIds: readonly string[] | undefined,
  available: ReadonlyMap<string, ProjectInputAttachmentReference>,
): readonly ProjectInputAttachmentReference[] {

  return (attachmentIds ?? []).map((attachmentId) => {
    const attachment = available.get(attachmentId);
    if (attachment === undefined) throw new Error("MANAGER_JIRA_ATTACHMENT_MISSING");
    return structuredClone(attachment);
  });
}

/** Copy immutable plan, requirement and criterion coordinates into a work-item binding. */
function planTaskBinding(
  planVersion: PlanVersionRecord,
  task: PlanVersionRecord["content"]["tasks"][number],
) {
  return {
    planVersionId: planVersion.id,
    planVersionOrdinal: planVersion.ordinal,
    planVersionHash: planVersion.contentHash,
    taskKey: task.taskKey,
    taskId: task.taskId,
    taskHash: task.taskHash,
    workKind: task.kind,
    templateVersion: planVersion.content.templateVersion,
    requirementSetId: planVersion.requirementSetBinding.requirementSetId,
    requirementSetVersionId:
      planVersion.requirementSetBinding.requirementSetVersionId,
    requirementSetOrdinal:
      planVersion.requirementSetBinding.requirementSetOrdinal,
    requirementSetContentHash:
      planVersion.requirementSetBinding.requirementSetContentHash,
    requirementKeys: task.requirementKeys,
    acceptanceCriterionKeys: task.acceptanceCriterionKeys,
  };
}

/** Reconstruct a minimal dispatch plan from stored Task bindings, retaining recorded hashes and supported Git grants rather than authoring new scope. */
function rehydrateBoundPlanVersion(
  state: WorkItemState,
  binding: NonNullable<WorkItemState["planTask"]>,
  managerId: string,
  proposedAt: string,
): PlanVersionRecord {
  const milestoneId = state.milestoneId ?? `milestone:${state.id}`;
  const featureId = state.kind === "feature"
    ? state.id
    : state.parentId ?? `feature:${state.id}`;
  const templateKind = binding.templateVersion.startsWith("manager-authored-")
    ? "managerAuthored"
    : state.kind === "investigation"
      ? "research"
      : "softwareDelivery";
  const taskKind = binding.workKind ?? (state.kind === "investigation"
    ? "investigation"
    : state.kind === "test"
      ? "test"
      : "implementation");
  return {
    id: binding.planVersionId,
    ordinal: binding.planVersionOrdinal,
    contentHash: binding.planVersionHash,
    requirementSetBinding: {
      tenantId: state.tenantId,
      projectId: state.projectId,
      requirementSetId: binding.requirementSetId,
      requirementSetVersionId: binding.requirementSetVersionId,
      requirementSetOrdinal: binding.requirementSetOrdinal,
      requirementSetContentHash: binding.requirementSetContentHash,
    },
    content: {
      objectiveRef: state.descriptionRef,
      templateKind,
      templateVersion: binding.templateVersion,
      milestones: [{
        milestoneId,
        titleRef: `title:${milestoneId}`,
        featureIds: [featureId],
      }],
      features: [{
        featureId,
        milestoneId,
        titleRef: `title:${featureId}`,
        taskIds: [binding.taskId],
      }],
      tasks: [{
        taskId: binding.taskId,
        taskKey: binding.taskKey,
        taskHash: binding.taskHash,
        milestoneId,
        featureId,
        kind: taskKind,
        titleRef: state.titleRef,
        descriptionRef: state.descriptionRef,
        requirementKeys: binding.requirementKeys,
        acceptanceCriterionKeys: binding.acceptanceCriterionKeys,
        ...(state.executionContract?.designSkill === undefined ? {} : { designSkill: state.executionContract.designSkill }),
        ...(state.executionContract?.helperProfileIds === undefined ? {} : { helperProfileIds: [...state.executionContract.helperProfileIds] }),
        ...(state.executionContract?.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(state.executionContract.reviewedAssets) }),
        ...(state.executionContract?.git === undefined ? {} : { git: structuredClone(state.executionContract.git) }),
        ...(state.executionContract?.githubOperations === undefined ? {} : { githubOperations: structuredClone(state.executionContract.githubOperations) }),
        ...(state.executionContract?.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(state.executionContract.gitUpstreamRefresh) }),
      }],
      assumptions: [],
      openQuestions: [],
    },
    authoredBy: { kind: "agent", id: managerId },
    contextReceiptId:
      `context:manager-command:${state.id}:${state.assignmentGeneration}`,
    policyVersion: "policy:manager-command-v1",
    proposedAt,
  };
}

/** Strip the first reference namespace for the human-readable assignment summary. */
function displayRef(value: string): string {
  const separator = value.indexOf(":");
  return separator === -1 ? value : value.slice(separator + 1);
}


/** Check the persisted hierarchy command envelope and clone it before replay. */
function readPersistedCommand(value: object): PersistedManagerHierarchyCommand {
  const command = value as Partial<PersistedManagerHierarchyCommand>;
  if (
    typeof command.tenantId !== "string" ||
    typeof command.projectId !== "string" ||
    typeof command.sourceMessageId !== "string" ||
    typeof command.managerId !== "string" ||
    typeof command.decision !== "object" ||
    command.decision === null ||
    !Array.isArray(command.attachments)
  ) {
    throw new Error("MANAGER_HIERARCHY_COMMAND_INVALID");
  }
  return structuredClone(command as PersistedManagerHierarchyCommand);
}

/** Exclude journal command kinds owned by other handlers before reading a hierarchy decision. */
function readPersistedCommandMaybe(
  value: object,
): PersistedManagerHierarchyCommand | undefined {
  return ["managerMcp", "managedActivation", "acceptedPlanMaterialization", "humanProjectDecision", "humanOperatorRetry", "humanTaskRetry", "humanParentTask", "humanTaskReply", "humanTaskTakeoverAnswer"].includes(String((value as { readonly commandKind?: unknown }).commandKind))
    ? undefined
    : readPersistedCommand(value);
}

/** Select only accepted-plan materialization entries from the shared command journal. */
function readAcceptedPlanCommandMaybe(
  value: object,
): PersistedAcceptedPlanCommand | undefined {
  return (value as { readonly commandKind?: unknown }).commandKind ===
    "acceptedPlanMaterialization"
    ? readAcceptedPlanCommand(value)
    : undefined;
}

/** Validate the accepted-plan command envelope before replaying its stored plan version. */
function readAcceptedPlanCommand(value: object): PersistedAcceptedPlanCommand {
  const command = value as Partial<PersistedAcceptedPlanCommand>;
  if (
    command.commandKind !== "acceptedPlanMaterialization" ||
    typeof command.tenantId !== "string" ||
    typeof command.projectId !== "string" ||
    typeof command.sourceMessageId !== "string" ||
    typeof command.managerId !== "string" ||
    typeof command.reply !== "string" ||
    typeof command.planId !== "string" ||
    typeof command.planVersion !== "object" ||
    command.planVersion === null ||
    Array.isArray(command.planVersion)
  ) throw new Error("MANAGER_ACCEPTED_PLAN_COMMAND_INVALID");
  return structuredClone(command as PersistedAcceptedPlanCommand);
}

/** Accept appended or deduplicated work-item steps and preserve version versus replay-key conflicts. */
function requireCommitted(status: string): void {
  if (status !== "appended" && status !== "deduplicated") {
    throw new Error(
      status === "versionConflict"
        ? "MANAGER_JIRA_ACTION_VERSION_CONFLICT"
        : "MANAGER_JIRA_ACTION_IDEMPOTENCY_CONFLICT",
    );
  }
}
