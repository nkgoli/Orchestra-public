/** Consultant Task commands bind submissions and recovery to the assigned owner and attempt. The Feature-owned create/start composite is a compatibility path with explicit scope checks. */
import type {
  ProjectJiraProjection,
  WorkArtifactPolicy,
  WorkItemExecutionContract,
  WorkItemKind,
  WorkItemState,
} from "../domain/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, WORK_ITEM_DEFINITION_FIELDS, taskReportNeedsWork, type AdjustableLimitsPort } from "../domain/index.js";
import { withTaskWorkReport } from "./task-reporting.js";
import type {
  AgentBridgeTaskPacket,
  AgentTaskUpdate,
} from "../ports/index.js";
import type {
  WorkItemCommandAuthority,
  WorkItemService,
} from "./work-item-service.js";

const TASK_KINDS = new Set<WorkItemKind>([
  "story",
  "implementation",
  "bug",
  "investigation",
  "design",
  "review",
  "test",
  "security",
  "documentation",
  "release",
  "incident",
  "decision",
  "approval",
  "chore",
]);

export interface ConsultantTaskCreateInput {
  readonly clientRef: string;
  readonly title: string;
  readonly description: string;
  readonly kind: Exclude<WorkItemKind, "epic" | "feature">;
  readonly priority: "P0" | "P1" | "P2" | "P3" | "P4";
  readonly artifactPolicy?: WorkArtifactPolicy;
  readonly previewOperationBudget?: number;
  readonly acceptanceCriteria: readonly string[];
  readonly evidenceRequirements: readonly string[];
  readonly stopCondition: string;
  readonly dependencyWorkItemIds: readonly string[];
}

export interface ConsultantTaskServiceDependencies {
  readonly workItems: Pick<
    WorkItemService,
    | "read"
    | "readAtVersion"
    | "create"
    | "ready"
    | "claim"
    | "start"
    | "link"
    | "submitCandidate"
    | "completeOwnerSubmission"
    | "completeHumanSubmission"
  >;
  readonly projectJira: (projectId: string) => Promise<ProjectJiraProjection>;
  readonly digest: (value: string) => string;
  readonly uuid: (scope: string) => string;
  /** True when the authoring Agent recorded an explicit review policy for this Task (`completion: "managerReview"`). */
  readonly reviewRequired?: (state: WorkItemState) => Promise<boolean>;
  /** ADR-300: merge a routine result's changes into the project branch before its Task closes. */
  readonly mergeResult?: (state: WorkItemState) => Promise<{ readonly status: string }>;
  /** ADR-344: start the project's checks on a just-submitted result, whatever its completion policy. */
  readonly prepareResult?: (state: WorkItemState) => Promise<void>;
  /** ADR-327: the human-set limits on what a subagent reads of its linked work. */
  readonly limits?: AdjustableLimitsPort;
  /** ADR-380: told, once per attempt and Task version, which fields changed since the attempt's binding; never refuses a call. */
  readonly bindingDrift?: (drift: ConsultantTaskBindingDrift) => Promise<void> | void;
}

/** ADR-380: a Task that changed since an attempt's binding without leaving its owner; the field names are the Task record's own. */
export interface ConsultantTaskBindingDrift {
  readonly projectId: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly boundVersion: number;
  readonly currentVersion: number;
  readonly fields: readonly string[];
}

/** Apply runtime-scoped Task commands and recover committed reports without replaying publication effects. */
export class ConsultantTaskService {
  readonly #dependencies: ConsultantTaskServiceDependencies;
  /** ADR-380: the fields changed since an attempt's binding, by attempt and Task version, bounded; read once per version. */
  readonly #bindingChanges = new Map<string, readonly string[]>();

  /** Retain the authoritative work-item store and deterministic identity helpers used by composite commands. */
  constructor(dependencies: ConsultantTaskServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** The human-set limits on a subagent's reads. */
  get limits(): AdjustableLimitsPort {
    return this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  }

  /** Read the Jira projection for the project bound into this runtime packet. */
  project(packet: AgentBridgeTaskPacket): Promise<ProjectJiraProjection> {
    return this.#dependencies.projectJira(packet.task.scope.projectId);
  }

  /** Resume a deterministic child Task creation/start under an owned active Feature, preserving its plan and requiring closed sibling dependencies. */
  async create(
    packet: AgentBridgeTaskPacket,
    input: ConsultantTaskCreateInput,
  ): Promise<WorkItemState> {
    validateCreate(input);
    const feature = await this.#assignedFeature(packet);
    const featurePlanTask = feature.planTask;
    if (featurePlanTask === undefined) {
      throw new Error("CONSULTANT_FEATURE_SCOPE_FORBIDDEN");
    }
    const taskUuid = this.#dependencies.uuid(JSON.stringify([
      "orchestra-consultant-task-v1",
      packet.task.scope.projectId,
      feature.id,
      input.clientRef,
    ]));
    const taskId = `task:${taskUuid}`;
    const taskKey = `TASK-${taskUuid.slice(0, 8).toUpperCase()}`;
    const inheritedArtifactPolicy =
      input.artifactPolicy ?? feature.executionContract?.artifactPolicy;
    const inheritedPreviewOperationBudget =
      input.previewOperationBudget ??
      feature.executionContract?.previewOperationBudget;
    const executionContract: WorkItemExecutionContract = {
      action: feature.executionContract?.action ?? "work",
      ...(inheritedArtifactPolicy === undefined
        ? {}
        : { artifactPolicy: inheritedArtifactPolicy }),
      ...(inheritedPreviewOperationBudget === undefined
        ? {}
        : { previewOperationBudget: inheritedPreviewOperationBudget }),
      acceptanceCriteria: [...input.acceptanceCriteria],
      evidenceRequirements: [...input.evidenceRequirements],
      stopCondition: input.stopCondition,
    };
    const planTask = {
      ...featurePlanTask,
      taskKey,
      taskId,
      taskHash: `sha256:${this.#dependencies.digest(JSON.stringify({
        taskId,
        title: input.title,
        description: input.description,
        kind: input.kind,
        executionContract,
        dependencyWorkItemIds: input.dependencyWorkItemIds,
      }))}`,
      workKind: input.kind,
      templateVersion: "consultant-task-v2",
      acceptanceCriterionKeys: input.acceptanceCriteria.map(
        (_criterion, index) => `${taskKey}-AC-${index + 1}`,
      ),
    };
    const jira = await this.#dependencies.projectJira(
      packet.task.scope.projectId,
    );
    if (jira.truncated) {
      throw new Error("CONSULTANT_TASK_PROJECT_CONTEXT_TRUNCATED");
    }
    const competingTask = jira.items.find((candidate) =>
      candidate.level === "task" &&
      candidate.id !== taskId &&
      candidate.parentId === feature.id &&
      ["CLAIMED", "IN_PROGRESS", "VERIFYING"].includes(candidate.state) &&
      candidate.assignedTo?.kind === "agent" &&
      candidate.assignedTo.id === packet.agentId
    );
    if (competingTask !== undefined) {
      throw new Error("CONSULTANT_TASK_ACTIVE_CHILD_EXISTS");
    }
    const baseAuthority = authority(packet, feature);
    const dependencies: WorkItemState[] = [];
    for (const dependencyWorkItemId of input.dependencyWorkItemIds) {
      const dependency = await this.#dependencies.workItems.read(
        dependencyWorkItemId,
        baseAuthority,
      );
      if (
        dependency === undefined ||
        dependency.id === taskId ||
        dependency.parentId !== feature.id ||
        dependency.kind === "epic" ||
        dependency.kind === "feature"
      ) {
        throw new Error("CONSULTANT_TASK_DEPENDENCY_SCOPE_INVALID");
      }
      if (dependency.lifecycle !== "CLOSED") {
        throw new Error("CONSULTANT_TASK_DEPENDENCY_OPEN");
      }
      dependencies.push(dependency);
    }
    let state = await this.#dependencies.workItems.read(taskId, baseAuthority);
    if (state === undefined) {
      const result = await this.#dependencies.workItems.create(
        {
          expectedVersion: 0,
          // The global event-store idempotency namespace must not depend on a
          // model-authored semantic ref alone. Orchestra derives one standard,
          // stable UUID from the exact project/Feature/ref identity, so an
          // exact retry deduplicates while another project cannot collide.
          idempotencyKey: `consultant-task-create:${taskUuid}`,
          idempotencyFingerprint: this.#dependencies.digest(
            JSON.stringify([
              "consultant-task-create-v2",
              packet.task.scope.projectId,
              feature.id,
              input,
            ]),
          ),
          input: {
            id: taskId,
            key: taskKey,
            milestoneId: feature.milestoneId,
            parentId: feature.id,
            titleRef: `title:${input.title}`,
            descriptionRef: `description:${input.description}`,
            kind: input.kind,
            priority: input.priority,
            readyPolicyVersionId: "ready:consultant-task-v1",
            donePolicyVersionId: "done:consultant-task-v1",
            originRef: `consultant:${packet.attemptId}:${input.clientRef}`,
            // The child retains the approved requirement-set/plan coordinate,
            // but its executable binding and criteria are the consultant's
            // bounded Task contract rather than a copy of the parent Feature.
            planTask,
            executionContract,
          },
        },
        baseAuthority,
      );
      requireCommitted(result.append.status);
      state = result.requestedState;
    } else if (
      state.parentId !== feature.id ||
      state.milestoneId !== feature.milestoneId ||
      state.kind !== input.kind ||
      state.priority !== input.priority ||
      state.titleRef !== `title:${input.title}` ||
      state.descriptionRef !== `description:${input.description}`
      || JSON.stringify(state.planTask) !== JSON.stringify(planTask)
      || JSON.stringify(state.executionContract) !== JSON.stringify(executionContract)
    ) {
      throw new Error("CONSULTANT_TASK_SCOPE_CONFLICT");
    }

    for (const dependency of dependencies) {
      const dependencyWorkItemId = dependency.id;
      if (!state.links.some(({ kind, targetId }) =>
        kind === "depends_on" && targetId === dependencyWorkItemId
      )) {
        const linked = await this.#dependencies.workItems.link({
          workItemId: state.id,
          expectedVersion: state.version,
          idempotencyKey: `${state.id}:depends-on:${dependencyWorkItemId}`,
          idempotencyFingerprint:
            `${state.id}:depends-on:${dependencyWorkItemId}:consultant-task-v1`,
          relationship: {
            kind: "depends_on",
            sourceId: state.id,
            targetId: dependencyWorkItemId,
            hard: true,
          },
        }, baseAuthority);
        requireCommitted(linked.append.status);
        state = linked.requestedState;
      }
    }

    if (state.lifecycle === "BACKLOG") {
      state = await this.#step("ready", state, baseAuthority, {});
    }
    if (state.lifecycle === "READY") {
      state = await this.#step("claim", state, baseAuthority, {
        responsibilityAssignmentId:
          `responsibility:${state.id}:${packet.agentId}`,
      });
    }
    if (state.lifecycle === "CLAIMED") {
      state = await this.#step("start", state, baseAuthority, {
        assignmentGeneration: state.assignmentGeneration,
      });
    }
    if (
      state.lifecycle !== "IN_PROGRESS" ||
      state.assignments.findLast(({ active }) => active)?.owner.id !==
        packet.agentId
    ) {
      throw new Error("CONSULTANT_TASK_NOT_OWNED");
    }
    return state;
  }

  /**
   * Check that the Task is still this attempt's to work on. ADR-380: only authority refuses (another owner, a
   * new assignment generation, another recorded attempt, a Task no longer in progress, or a Task the Agent or
   * the human redefined). Any other change since the binding is drift and the call goes ahead.
   */
  async validate(packet: AgentBridgeTaskPacket): Promise<WorkItemState> {
    const state = await this.#ownedTask(packet);
    if (state.lifecycle !== "IN_PROGRESS" || !holdsAuthority(packet, state) || await this.#redefined(packet, state)) {
      throw new Error("CONSULTANT_TASK_BINDING_STALE");
    }
    return state;
  }

  /**
   * Recover only a previously committed submission after its notification ACK was
   * lost. This does not authorize another capture/publication or a new Task effect.
   * submit() still verifies the complete original fingerprint before deduplicating.
   */
  async replaySubmission(packet: AgentBridgeTaskPacket, update: AgentTaskUpdate, reportInputDigest?: string): Promise<AgentTaskUpdate | undefined> {
    const state = await this.#ownedTask(packet);
    const expectedId = `submission:${this.#dependencies.digest(JSON.stringify([state.id, update.idempotencyKey]))}`;
    const submission = state.submissions.find(item => item.id === expectedId);
    if (state.lifecycle === "IN_PROGRESS" && submission === undefined) return undefined;
    if (update.kind !== "submission" || (state.lifecycle !== "IN_PROGRESS" && state.lifecycle !== "VERIFYING" &&
      state.lifecycle !== "CLOSED") || !attemptMatches(packet, state) ||
        submission?.id !== expectedId || submission.submittedBy.id !== packet.agentId ||
        submission.submittedBy.agentAttemptId !== packet.attemptId || submission.workReport?.inputDigest !== reportInputDigest) {
      throw new Error("CONSULTANT_TASK_BINDING_STALE");
    }
    const preparedRefs = submission.artifactRefs.filter((reference) =>
      reference.startsWith("artifact:git-candidate:") || reference.startsWith("artifact:project-output-revision:"));
    const restored = submission.workReport ? withTaskWorkReport(update, submission.workReport) : update;
    return { ...restored, artifactRefs: [...new Set([...restored.artifactRefs, ...preparedRefs])] };
  }

  /** Commit the owner’s report before chat delivery. Exact replays reuse the submission; incomplete reports retain active work and complete reports follow the recorded settlement policy. */
  async submit(
    packet: AgentBridgeTaskPacket,
    update: AgentTaskUpdate,
    terminalRequest?: import("../domain/index.js").AgentTerminalRequestReceipt,
    options: { readonly deferSettlement?: boolean } = {},
  ): Promise<WorkItemState> {
    if (update.kind !== "submission") {
      throw new Error("CONSULTANT_TASK_SUBMISSION_INVALID");
    }
    const state = await this.#ownedTask(packet);
    if (terminalRequest !== undefined && (terminalRequest.binding.tenantId !== packet.task.scope.tenantId ||
        terminalRequest.binding.projectId !== state.projectId || terminalRequest.binding.taskId !== state.id ||
        terminalRequest.requestIdentityHash !== this.#dependencies.digest(JSON.stringify([
          terminalRequest.binding, "POST", "/agent/v1/updates", update.idempotencyKey,
        ])))) throw new Error("CONSULTANT_TASK_BINDING_STALE");
    const prior = state.submissions.find(item => item.id === `submission:${this.#dependencies.digest(JSON.stringify([state.id, update.idempotencyKey]))}`);
    if (prior !== undefined || state.lifecycle === "CLOSED") {
      if (!attemptMatches(packet, state) || packet.task.assignmentGeneration !== undefined && packet.task.assignmentGeneration !== state.assignmentGeneration ||
        prior?.id !== `submission:${this.#dependencies.digest(JSON.stringify([state.id, update.idempotencyKey]))}` ||
        prior.summaryRef !== `summary:${update.summary}` || JSON.stringify(prior.artifactRefs) !== JSON.stringify(update.artifactRefs) ||
        JSON.stringify(prior.checkRefs) !== JSON.stringify(update.checkRefs) ||
        JSON.stringify(prior.evidenceRefs) !== JSON.stringify(update.evidenceRefs ?? []) ||
        JSON.stringify(prior.risks) !== JSON.stringify(update.risks ?? []) ||
        JSON.stringify(prior.selfCheckReport) !== JSON.stringify(update.selfCheckReport) ||
        JSON.stringify(prior.workReport) !== JSON.stringify(update.workReport) ||
        (prior.terminalRequest !== undefined && terminalRequest !== undefined &&
          JSON.stringify(prior.terminalRequest) !== JSON.stringify(terminalRequest)) ||
        JSON.stringify(prior.reviewReport) !== JSON.stringify(update.reviewReport)) throw new Error("CONSULTANT_TASK_BINDING_STALE");
      return state.lifecycle === "VERIFYING" && !options.deferSettlement ? this.#closeRoutineOwnerSubmission(packet, state) : state;
    }
    if (
      state.lifecycle !== "IN_PROGRESS" &&
      state.lifecycle !== "VERIFYING"
    ) {
      throw new Error("CONSULTANT_TASK_NOT_SUBMITTABLE");
    }
    if (!holdsAuthority(packet, state)) {
      throw new Error("CONSULTANT_TASK_BINDING_STALE");
    }
    await this.#validateReviewSubmission(packet, state, update);
    const expectedVersion = state.lifecycle === "IN_PROGRESS"
      ? await this.#submissionVersion(packet, state)
      : packet.task.workItemVersion;
    const result = await this.#dependencies.workItems.submitCandidate(
      {
        workItemId: state.id,
        // An overlay-only Manager update does not change execution authority,
        // so the first submission commits against the canonical current
        // version. On an acknowledgement retry the packet version remains the
        // pre-submit version, allowing the event store to deduplicate the
        // original command instead of accepting a different submission.
        expectedVersion,
        idempotencyKey: `consultant-task-submit:${state.id}:${update.idempotencyKey}`,
        idempotencyFingerprint: this.#dependencies.digest(
          JSON.stringify([
            "consultant-task-submit-v1",
            state.id,
            packet.task.workItemVersion,
            update,
          ]),
        ),
        submission: {
          notificationKey: update.idempotencyKey,
          ...(terminalRequest === undefined || taskReportNeedsWork(state.executionContract, update) ? {} : {
            terminalRequest: structuredClone(terminalRequest),
          }),
          ...(update.selfCheckReport === undefined ? {} : { selfCheckReport: structuredClone(update.selfCheckReport) }),
          ...(update.workReport === undefined ? {} : { workReport: structuredClone(update.workReport) }),
          id: `submission:${this.#dependencies.digest(JSON.stringify([
            state.id,
            update.idempotencyKey,
          ]))}`,
          summaryRef: `summary:${update.summary}`,
          artifactRefs: [...update.artifactRefs],
          checkRefs: [...update.checkRefs],
          evidenceRefs: [...(update.evidenceRefs ?? [])],
          risks: [...(update.risks ?? [])],
          ...(update.reviewReport === undefined
            ? {}
            : { reviewReport: structuredClone(update.reviewReport) }),
        },
      },
      authority(packet, state),
    );
    requireCommitted(result.append.status);
    return result.requestedState.lifecycle === "VERIFYING" && !options.deferSettlement
      ? this.#closeRoutineOwnerSubmission(packet, result.requestedState)
      : result.requestedState;
  }

  /** Resume the recorded result's settlement after durable delivery, under the same owner/attempt/generation fences. */
  async settleSubmission(packet: AgentBridgeTaskPacket): Promise<WorkItemState> {
    const state = await this.#ownedTask(packet);
    if (!attemptMatches(packet, state) ||
        packet.task.assignmentGeneration !== undefined && packet.task.assignmentGeneration !== state.assignmentGeneration ||
        state.submissions.at(-1)?.submittedBy.agentAttemptId !== packet.attemptId ||
        await this.#redefined(packet, state)) throw new Error("CONSULTANT_TASK_BINDING_STALE");
    return state.lifecycle === "VERIFYING" ? this.#closeRoutineOwnerSubmission(packet, state) : state;
  }

  /** Settle routine owner work immediately; explicit human direction and independent review keep their recorded decision paths. */
  async #closeRoutineOwnerSubmission(packet: AgentBridgeTaskPacket, state: WorkItemState): Promise<WorkItemState> {
    // ADR-344: checks start now, so they are done by the time the result settles or is reviewed; a failure to start
    // leaves settlement to start them.
    await this.#dependencies.prepareResult?.(state).catch(() => undefined);
    if (state.executionContract?.humanDirection !== undefined || state.executionContract?.reviewTask !== undefined ||
        state.kind === "approval") return state;
    // ADR-271: an explicitly reviewed Task keeps its recorded decision path.
    if (await this.#dependencies.reviewRequired?.(state) === true) return state;
    const project = await this.#dependencies.projectJira(state.projectId);
    if (project.truncated || project.items.some(item => item.state !== "CLOSED" && item.state !== "CANCELLED" &&
        item.executionContract?.reviewTask?.kind === "consolidatedReview" &&
        item.executionContract.reviewTask.subjectWorkItemId === state.id)) return state;
    if (!attemptMatches(packet, state) || state.submissions.at(-1)?.submittedBy.agentAttemptId !== packet.attemptId) {
      throw new Error("CONSULTANT_TASK_BINDING_STALE");
    }
    const submission = state.submissions.at(-1)!;
    // ADR-300: the changes merge into the project branch first. A blocked merge leaves the
    // result submitted; settlement then hands the reason to the Agent. ADR-344: while the
    // project's checks hold it, it stays submitted until they end.
    const merge = await this.#dependencies.mergeResult?.(state);
    if (merge?.status === "blocked" || merge?.status === "waiting") return state;
    const key = `owner-task-close:${state.id}:${submission.id}`;
    const result = await this.#dependencies.workItems.completeOwnerSubmission({
      workItemId: state.id, expectedVersion: state.version,
      idempotencyKey: key, idempotencyFingerprint: key,
    }, authority(packet, state));
    if (result.append.status === "versionConflict") {
      // The managed lifecycle may have closed the exact same report between
      // submitCandidate and owner closure. Treat that settled report as success;
      // any other concurrent transition retains its ordinary conflict.
      const current = await this.#ownedTask(packet);
      if (current.lifecycle === "CLOSED" && current.resolutions.at(-1)?.code === "COMPLETED" &&
          current.submissions.at(-1)?.id === submission.id &&
          current.submissions.at(-1)?.submittedBy.agentAttemptId === packet.attemptId) return current;
    }
    requireCommitted(result.append.status);
    return result.requestedState;
  }

  /** Durable outbox recovery reads the owner's committed report, never provider prose. */
  async committedSubmission(packet: AgentBridgeTaskPacket): Promise<AgentTaskUpdate | null> {
    const state = await this.#ownedTask(packet);
    const report = state.submissions.at(-1);
    if (!report?.notificationKey || !attemptMatches(packet, state) ||
        packet.task.assignmentGeneration !== undefined && packet.task.assignmentGeneration !== state.assignmentGeneration ||
        report.submittedBy.agentAttemptId !== packet.attemptId || report.submittedBy.id !== packet.agentId ||
        !["IN_PROGRESS", "VERIFYING", "CLOSED"].includes(state.lifecycle)) return null;
    const needsWork = taskReportNeedsWork(state.executionContract, report);
    return {
      kind: needsWork ? "progress" : "submission",
      summary: report.summaryRef.replace(/^summary:/u, ""), idempotencyKey: report.notificationKey,
      artifactRefs: report.artifactRefs, checkRefs: report.checkRefs, evidenceRefs: report.evidenceRefs, risks: report.risks,
      ...(needsWork || report.workReport === undefined ? {} : { workReport: report.workReport }),
      ...(needsWork || report.selfCheckReport === undefined ? {} : { selfCheckReport: report.selfCheckReport }),
      ...(needsWork || report.reviewReport === undefined ? {} : { reviewReport: report.reviewReport }),
    };
  }

  /** Require the assigned review/fix/recheck contract, exact finding generations, independent actors and references included in this submission. */
  async #validateReviewSubmission(
    packet: AgentBridgeTaskPacket,
    state: WorkItemState,
    update: AgentTaskUpdate,
  ): Promise<void> {
    const contract = state.executionContract?.reviewTask;
    const report = update.reviewReport;
    if (contract === undefined && report === undefined) return;
    if (contract === undefined || report === undefined || contract.kind !== report.kind) {
      throw new Error("CONSULTANT_TASK_REVIEW_REPORT_REQUIRED");
    }
    const jira = await this.#dependencies.projectJira(state.projectId);
    if (jira.truncated) throw new Error("CONSULTANT_TASK_REVIEW_CONTEXT_TRUNCATED");
    const suppliedRefs = new Set([
      ...update.artifactRefs,
      ...update.checkRefs,
      ...(update.evidenceRefs ?? []),
    ]);
    if (contract.kind === "consolidatedReview" && report.kind === contract.kind) {
      if (state.kind !== "review") {
        throw new Error("CONSULTANT_TASK_REVIEW_KIND_INVALID");
      }
      const subject = await this.#dependencies.workItems.read(
        contract.subjectWorkItemId,
        authority(packet, state),
      );
      const subjectOwner = subject?.assignments.findLast(({ active }) => active)?.owner;
      if (
        subject === undefined ||
        subject.projectId !== state.projectId ||
        subject.version !== contract.subjectVersion ||
        subjectOwner?.kind !== "agent" ||
        subjectOwner.id === packet.agentId ||
        !suppliedRefs.has(contract.fullArtifactRoute)
      ) {
        throw new Error("CONSULTANT_TASK_REVIEW_SUBJECT_INVALID");
      }
      const existingIds = new Set((jira.reviewFindings ?? []).map(({ findingId }) => findingId));
      for (const finding of report.findings) {
        if (existingIds.has(finding.findingId)) {
          throw new Error("CONSULTANT_TASK_REVIEW_FINDING_INVALID");
        }
        if (finding.supportingCoordinates.some((reference) => !suppliedRefs.has(reference))) {
          throw new Error("CONSULTANT_TASK_REVIEW_SUPPORTING_REFERENCE_MISSING");
        }
      }
      return;
    }
    if (contract.kind === "findingFix" && report.kind === contract.kind) {
      requireExactFindingReferences(
        contract.findings,
        report.fixes.map(({ findingId, expectedGeneration }) => ({
          findingId,
          expectedGeneration,
        })),
      );
      for (const fix of report.fixes) {

        const finding = (jira.reviewFindings ?? []).find(
          ({ findingId }) => findingId === fix.findingId,
        );
        if (
          finding === undefined ||
          finding.sourceReviewWorkItemId !== contract.reviewWorkItemId ||
          finding.generation !== fix.expectedGeneration ||
          finding.lifecycle === "resolved" ||
          finding.author.id === packet.agentId ||
          [...fix.evidenceRefs, ...fix.checkRefs, ...fix.diffRefs, ...fix.artifactRefs]
            .some((reference) => !suppliedRefs.has(reference))
        ) {
          throw new Error("CONSULTANT_TASK_REVIEW_FIX_INVALID");
        }
      }
      return;
    }
    if (contract.kind === "focusedRecheck" && report.kind === contract.kind) {
      if (state.kind !== "review") {
        throw new Error("CONSULTANT_TASK_RECHECK_KIND_INVALID");
      }
      requireExactFindingReferences(
        contract.findings.map(({ findingId, expectedGeneration }) => ({
          findingId,
          expectedGeneration: expectedGeneration + 1,
        })),
        report.dispositions.map(({ findingId, expectedGeneration }) => ({
          findingId,
          expectedGeneration,
        })),
      );
      for (const disposition of report.dispositions) {

        const finding = (jira.reviewFindings ?? []).find(
          ({ findingId }) => findingId === disposition.findingId,
        );
        if (
          finding === undefined ||
          finding.sourceReviewWorkItemId !== contract.reviewWorkItemId ||
          finding.generation !== disposition.expectedGeneration ||
          finding.lifecycle !== "recheckRequested" ||
          finding.recheck?.workItemId !== state.id ||
          finding.fix?.workItemId !== contract.fixWorkItemId ||
          finding.fix.proposedBy.id === packet.agentId ||
          [...disposition.evidenceRefs, ...disposition.checkRefs]
            .some((reference) => !suppliedRefs.has(reference))
        ) {
          throw new Error("CONSULTANT_TASK_REVIEW_DISPOSITION_INVALID");
        }
      }
      const existingIds = new Set((jira.reviewFindings ?? []).map(({ findingId }) => findingId));
      for (const finding of report.newFindings ?? []) {
        if (existingIds.has(finding.findingId)) {
          throw new Error("CONSULTANT_TASK_RECHECK_NEW_FINDING_INVALID");
        }
        if (finding.supportingCoordinates.some((reference) => !suppliedRefs.has(reference))) {
          throw new Error("CONSULTANT_TASK_REVIEW_SUPPORTING_REFERENCE_MISSING");
        }
      }
      return;
    }
    throw new Error("CONSULTANT_TASK_REVIEW_REPORT_INVALID");
  }

  /** ADR-380: the owner's submission commits against the current version; a change since the binding is drift, not a refusal. */
  async #submissionVersion(
    packet: AgentBridgeTaskPacket,
    state: WorkItemState,
  ): Promise<number> {
    if (!holdsAuthority(packet, state) || await this.#redefined(packet, state)) {
      throw new Error("CONSULTANT_TASK_BINDING_STALE");
    }
    return state.version;
  }

  /**
   * ADR-380: whether the Agent or the human redefined the Task since the attempt's binding. The fields that changed, ignoring
   * attention overlays and incomplete reports, are read once per attempt and Task version; any other change is reported once as
   * drift and goes ahead. Field names are the Task record's own, never its content. A version that cannot be read refuses nothing.
   */
  async #redefined(
    packet: AgentBridgeTaskPacket,
    state: WorkItemState,
  ): Promise<boolean> {
    if (state.version <= packet.task.workItemVersion) return false;
    const key = `${packet.attemptId}\0${state.id}\0${state.version}`;
    let fields = this.#bindingChanges.get(key);
    if (fields === undefined) {
      const bound = await this.#dependencies.workItems.readAtVersion(
        state.id,
        packet.task.workItemVersion,
        authority(packet, state),
      ).catch(() => undefined);
      if (bound === undefined) return false;
      fields = changedFields(withoutOverlay(bound), withoutOverlay(state));
      if (this.#bindingChanges.size >= BINDING_CHANGES_KEPT) this.#bindingChanges.clear();
      this.#bindingChanges.set(key, fields);
      const drift = fields.filter((field) => !TASK_DEFINITION_FIELDS.has(field));
      if (drift.length > 0 && drift.length === fields.length) {
        try {
          await this.#dependencies.bindingDrift?.({ projectId: state.projectId, workItemId: state.id, attemptId: packet.attemptId,
            boundVersion: packet.task.workItemVersion, currentVersion: state.version, fields: drift.slice(0, DRIFT_FIELDS_NAMED) });
        } catch {
          // A warning never refuses the owner's call.
        }
      }
    }
    return fields.some((field) => TASK_DEFINITION_FIELDS.has(field));
  }

  /** Require an executable child Task with an active assignment to this agent; callers separately check attempt and lifecycle. */
  async #ownedTask(packet: AgentBridgeTaskPacket): Promise<WorkItemState> {
    const provisional = authority(packet, {
      workspaceId: `workspace:${packet.task.scope.projectId}`,
      classification: ["internal"],
      aclSnapshotId: "acl:agent-bridge",
      retentionPolicyId: "retention:agent-bridge",
    });
    const state = await this.#dependencies.workItems.read(
      packet.task.workItemId,
      provisional,
    );
    const owner = state?.assignments.findLast(({ active }) => active)?.owner;
    if (
      state === undefined ||
      state.kind === "epic" ||
      state.kind === "feature" ||
      // ADR-267: a flat Task has no parent; ownership and kind are the whole fence.
      owner?.kind !== "agent" ||
      owner.id !== packet.agentId
    ) {
      throw new Error("CONSULTANT_TASK_NOT_OWNED");
    }
    return state;
  }

  /** Resolve this packet’s Feature or parent and require an active planned Feature owned by the same agent. */
  async #assignedFeature(packet: AgentBridgeTaskPacket): Promise<WorkItemState> {
    const provisional = authority(packet, {
      workspaceId: `workspace:${packet.task.scope.projectId}`,
      classification: ["internal"],
      aclSnapshotId: "acl:agent-bridge",
      retentionPolicyId: "retention:agent-bridge",
    });
    const assigned = await this.#dependencies.workItems.read(
      packet.task.workItemId,
      provisional,
    );
    if (assigned === undefined) throw new Error("CONSULTANT_FEATURE_NOT_FOUND");
    const feature = assigned.kind === "feature"
      ? assigned
      : assigned.parentId === undefined
        ? undefined
        : await this.#dependencies.workItems.read(
            assigned.parentId,
            authority(packet, assigned),
          );
    if (
      feature?.kind !== "feature" ||
      feature.lifecycle !== "IN_PROGRESS" ||
      feature.milestoneId === undefined ||
      feature.planTask === undefined ||
      feature.assignments.findLast(({ active }) => active)?.owner.id !==
        packet.agentId
    ) {
      throw new Error("CONSULTANT_FEATURE_SCOPE_FORBIDDEN");
    }
    return feature;
  }

  /** Commit one lifecycle step with a version-bound replay key; never advance from an uncommitted result. */
  async #step(
    method: "ready" | "claim" | "start",
    state: WorkItemState,
    commandAuthority: WorkItemCommandAuthority,
    extra: Record<string, unknown>,
  ): Promise<WorkItemState> {
    const command = {
      workItemId: state.id,
      expectedVersion: state.version,
      idempotencyKey: `${state.id}:${method}:${state.version}`,
      idempotencyFingerprint:
        `${state.id}:${method}:${state.version}:consultant-task-v1`,
      ...extra,
    };
    const operation = this.#dependencies.workItems[method] as (
      input: never,
      authority: WorkItemCommandAuthority,
    ) => Promise<{
      readonly append: { readonly status: string };
      readonly requestedState: WorkItemState;
    }>;
    const result = await operation.call(
      this.#dependencies.workItems,
      command as never,
      commandAuthority,
    );
    requireCommitted(result.append.status);
    return result.requestedState;
  }
}

/** Match the active owner and any recorded attempt/executor fences; older assignments may omit those optional fields. */
function attemptMatches(
  packet: AgentBridgeTaskPacket,
  state: WorkItemState,
): boolean {
  const owner = state.assignments.findLast(({ active }) => active)?.owner;
  return owner?.kind === "agent" &&
    owner.id === packet.agentId &&
    (owner.agentAttemptId === undefined ||
      owner.agentAttemptId === packet.attemptId) &&
    (owner.executorId === undefined || owner.executorId === packet.executorId);
}

/** ADR-380: the attempt still holds the Task: same owner and recorded attempt, and no later handover (assignment generation). */
function holdsAuthority(
  packet: AgentBridgeTaskPacket,
  state: WorkItemState,
): boolean {
  return attemptMatches(packet, state) &&
    (packet.task.assignmentGeneration === undefined || packet.task.assignmentGeneration === state.assignmentGeneration);
}

/**
 * ADR-380: the fields that define the work an attempt was given. Only the Agent or the human changes them, so a change ends the
 * attempt's authority; every other field is Orchestra's bookkeeping (dependency links, overlays, reports, checks, flags).
 */
const TASK_DEFINITION_FIELDS = WORK_ITEM_DEFINITION_FIELDS;
/** ADR-380: how many attempt and Task versions keep their compared fields before the record starts over. */
const BINDING_CHANGES_KEPT = 1_024;
/** ADR-380: at most this many changed fields are named in one drift report. */
const DRIFT_FIELDS_NAMED = 10;

/** ADR-380: the Task record's top-level fields that differ, by name only. */
function changedFields(bound: WorkItemState, current: WorkItemState): readonly string[] {
  const left = bound as unknown as Readonly<Record<string, unknown>>;
  const right = current as unknown as Readonly<Record<string, unknown>>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()
    .filter((key) => !structurallyEqual(left[key], right[key]));
}

/** Remove only version, attention and incomplete-report history before comparing execution-relevant state. */
function withoutOverlay(state: WorkItemState): WorkItemState {
  return {
    ...state,
    version: 0,
    // Same-owner incomplete observations add history without changing execution scope.
    submissions: state.submissions.filter(report => !taskReportNeedsWork(state.executionContract, report)),
    waitKind: "NONE",
    attention: "NORMAL",
    waitReasonRef: undefined,
  };
}

/** Compare nested state without depending on object key order, while retaining array order and exact key membership. */
function structurallyEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null ||
    typeof right !== "object" || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => structurallyEqual(value, right[index]));
  }
  const leftRecord = left as Readonly<Record<string, unknown>>;
  const rightRecord = right as Readonly<Record<string, unknown>>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) =>
      key === rightKeys[index] &&
      structurallyEqual(leftRecord[key], rightRecord[key])
    );
}

/** Compare finding IDs and generations as an order-independent list, retaining duplicate and cardinality differences. */
function requireExactFindingReferences(
  expected: readonly {
    readonly findingId: string;
    readonly expectedGeneration: number;
  }[],
  actual: readonly {
    readonly findingId: string;
    readonly expectedGeneration: number;
  }[],
): void {

  const normalize = (values: typeof expected) => [...values]
    .sort((left, right) => left.findingId.localeCompare(right.findingId, "en"));
  if (JSON.stringify(normalize(expected)) !== JSON.stringify(normalize(actual))) {
    throw new Error("CONSULTANT_TASK_REVIEW_SCOPE_MISMATCH");
  }
}

/** Combine runtime attribution and project scope with the loaded resource’s data-governance binding for typed work-item commands. */
function authority(
  packet: AgentBridgeTaskPacket,
  binding: Pick<
    WorkItemState,
    | "workspaceId"
    | "classification"
    | "aclSnapshotId"
    | "retentionPolicyId"
  >,
): WorkItemCommandAuthority {
  return {
    tenantId: packet.task.scope.tenantId,
    workspaceId: binding.workspaceId,
    projectId: packet.task.scope.projectId,
    classification: binding.classification,
    aclSnapshotId: binding.aclSnapshotId,
    retentionPolicyId: binding.retentionPolicyId,
    actor: {
      kind: "agent",
      id: packet.agentId,
      agentAttemptId: packet.attemptId,
      executorId: packet.executorId,
    },
    correlationId: packet.task.scope.journeyId,
    permissions: ["workItem:write"],
  };
}

/** Bound consultant-authored scope, evidence, artifact policy and dependency IDs before creating any events. */
function validateCreate(input: ConsultantTaskCreateInput): void {
  if (
    !TASK_KINDS.has(input.kind) ||
    !["P0", "P1", "P2", "P3", "P4"].includes(input.priority) ||
    !identifier(input.clientRef) ||
    !plainText(input.title, 256) ||
    !plainText(input.description, 4_096) ||
    !textList(input.acceptanceCriteria, 32, 2_048) ||
    !textList(input.evidenceRequirements, 32, 2_048) ||
    !plainText(input.stopCondition, 2_048) ||
    (input.artifactPolicy !== undefined &&
      !["evidenceOnly", "workspaceChanges", "projectOutput"].includes(
        input.artifactPolicy,
      )) ||
    (input.previewOperationBudget !== undefined &&
      (!Number.isSafeInteger(input.previewOperationBudget) ||
        input.previewOperationBudget < 1)) ||
    input.dependencyWorkItemIds.length > 32 ||
    new Set(input.dependencyWorkItemIds).size !== input.dependencyWorkItemIds.length ||
    input.dependencyWorkItemIds.some((value) => !identifier(value))
  ) {
    throw new Error("CONSULTANT_TASK_COMMAND_INVALID");
  }
}

/** Require a nonempty bounded list whose individual entries satisfy the text limit. */
function textList(values: readonly string[], limit: number, textLimit: number): boolean {
  return values.length > 0 && values.length <= limit &&
    values.every((value) => plainText(value, textLimit));
}

/** Admit bounded portable command/reference identifiers without whitespace or path separators. */
function identifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
}

/** Reject blank, oversized or NUL-containing text without rewriting the submitted value. */
function plainText(value: string, limit: number): boolean {
  return value.trim().length > 0 && value.length <= limit && !value.includes("\0");
}

/** Accept appended or replayed commands and surface version versus idempotency conflicts distinctly. */
function requireCommitted(status: string): void {
  if (status !== "appended" && status !== "deduplicated") {
    throw new Error(
      status === "versionConflict"
        ? "CONSULTANT_TASK_VERSION_CONFLICT"
        : "CONSULTANT_TASK_IDEMPOTENCY_CONFLICT",
    );
  }
}
