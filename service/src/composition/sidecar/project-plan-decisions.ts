/**
 * ADR-311 composition: each human plan decision or edit is a typed command, then the human's
 * message in the conversation and, through durable attention, exactly one Agent wake-up,
 * including after a restart. An inline One shot approval uses the submitting Manager's
 * reply instead. Every step leaves a bounded trace (DIAGNOSTICS.md): stable
 * codes, versions and counts keyed by the decision's idempotency key, never plan text.
 */
import {
  PROJECT_PLAN_EVENT_SCHEMA,
  ProjectPlanError,
  replayProjectPlan,
  type ApprovalState,
  type CommittedDomainEvent,
  type ProjectPlanDefault,
  type ProjectPlanState,
  type RegisteredProject,
} from "../../domain/index.js";
import {
  PROJECT_PLAN_HUMAN_DECISIONS,
  projectPlanDecisionMessage,
  projectPlanFailureCode,
  type ProjectPlanAuthority,
  type ProjectPlanCommandService,
} from "../../application/index.js";

export interface ProjectPlanDecisionDependencies {
  readonly commands: Pick<ProjectPlanCommandService, "decideStage" | "decideProposal" | "completeTaskByDefault" | "applyDecidedApproval" | "edit" | "editOutline" | "read">;
  /** The local human's authority for one plan decision. */
  readonly humanAuthority: (projectId: string, commandId: string) => ProjectPlanAuthority;
  /** Posts the human's decision message idempotently and returns its id. */
  readonly postDecision: (project: RegisteredProject, idempotencyKey: string, content: string) => Promise<string>;
  /** Records durable attention for the message; true while it is still pending. */
  readonly attention: (project: RegisteredProject, messageId: string) => Promise<boolean>;
  /** Wakes the Agent for a pending decision message. */
  readonly wake: (project: RegisteredProject, messageId: string, content: string) => void;
  /** The project head commit that pins an approved phase's artifacts, when known. */
  readonly headCommit: (projectId: string) => Promise<string | undefined>;
  /** The project's committed plan events, oldest first and bounded. */
  readonly planHistory: (projectId: string) => Promise<readonly CommittedDomainEvent[]>;
  /** Exact response receipts in the project room, read once at recovery if needed. */
  readonly committedReplyIds: (project: RegisteredProject) => Promise<ReadonlySet<string>>;
  /** Records one content-free trace of a decision step; absent where diagnostics are not composed. */
  readonly trace?: (event: ProjectPlanTrace) => void;
}

/** One plan decision step as operational evidence: stable codes, versions and counts only. */
export interface ProjectPlanTrace {
  readonly code: "PROJECT_PLAN_DECISION_COMMITTED" | "PROJECT_PLAN_DECISION_REFUSED" | "PROJECT_PLAN_DECISION_FAILED"
    | "PROJECT_PLAN_MESSAGE_DELIVERED" | "PROJECT_PLAN_MESSAGE_DELIVERY_FAILED" | "PROJECT_PLAN_DECISIONS_RECONCILED";
  readonly severity: "info" | "warning" | "error";
  readonly outcome: "succeeded" | "refused" | "failed";
  readonly projectId: string;
  /** `projectPlan:<operation>`, with the committed transition for a success. */
  readonly stage: string;
  /** The decision's idempotency key, which the app's failure record quotes as its operation. */
  readonly operationId?: string;
  readonly reasonCode?: string;
  readonly counters?: Readonly<Record<string, number>>;
}

/** The edit operations a trace counts by name; anything else counts only toward the total. */
const TRACED_OPS = new Set(["setGoal", "addStage", "updateStage", "moveStage", "removeStage", "setGate", "setLoop", "addTask", "updateTask",
  "moveTask", "removeTask", "recordDecision", "completeTask", "applyPlaybook", "startAt"]);

/** Distinct operation names one trace counts: with the total and its three version counters, twelve, the sink's bound. */
const MAX_TRACED_OP_NAMES = 8;

/** How many operations an edit carried, by name, within the trace's counter bound. */
function opCounters(ops: unknown): Record<string, number> {
  const counters: Record<string, number> = { ops: Array.isArray(ops) ? ops.length : 0 };
  for (const op of Array.isArray(ops) ? ops : []) {
    const name = (op as { readonly op?: unknown } | null)?.op;
    if (typeof name !== "string" || !TRACED_OPS.has(name)) continue;
    if (counters[name] === undefined && Object.keys(counters).length > MAX_TRACED_OP_NAMES) continue;
    counters[name] = (counters[name] ?? 0) + 1;
  }
  return counters;
}

/** The human's plan decisions and their startup recovery. */
export interface ProjectPlanDecisions {
  decideStage(project: RegisteredProject, input: {
    readonly expectedVersion: number; readonly stageId: string; readonly approvalId: string;
    readonly decision: "approve" | "anotherRound"; readonly feedback?: string; readonly idempotencyKey: string;
    /** ADR-337: the human's default approves after their wait. */
    readonly byDefault?: ProjectPlanDefault;
    readonly inlineReplyId?: string;
  }): Promise<ProjectPlanState>;
  decideProposal(project: RegisteredProject, input: {
    readonly expectedVersion: number; readonly proposalId: string; readonly decision: "accept" | "decline";
    readonly reason?: string; readonly idempotencyKey: string;
    /** ADR-337: the human's default accepts after their wait. */
    readonly byDefault?: ProjectPlanDefault;
  }): Promise<ProjectPlanState>;
  /** ADR-337: the human's default closes one of their tasks after their wait and tells the Agent to continue. */
  completeTaskByDefault(project: RegisteredProject, input: {
    readonly expectedVersion: number; readonly taskId: string; readonly byDefault: ProjectPlanDefault; readonly idempotencyKey: string;
  }): Promise<ProjectPlanState>;
  /** The human's own edit, such as completing a You task or moving a task (ADR-311 step 3). */
  edit(project: RegisteredProject, input: { readonly expectedVersion: number; readonly ops: unknown; readonly idempotencyKey: string }): Promise<ProjectPlanState>;
  /** The human's typed outline as one edit; an outline that changes nothing records nothing and wakes nobody. */
  editOutline(project: RegisteredProject, input: { readonly expectedVersion: number; readonly text: string; readonly idempotencyKey: string }): Promise<{ readonly version: number }>;
  /** Applies a phase approval decided through the generic approval command; false when it is not a phase approval or is already applied. */
  applyApproval(project: RegisteredProject, approval: ApprovalState, release: boolean): Promise<boolean>;
  /** Restores the message and attention of every committed human plan decision and edit without waking the Agent; returns how many were delivered. */
  reconcile(project: RegisteredProject): Promise<number>;
}

/** Builds the decision flow over plan commands, the conversation and durable attention. */
export function createProjectPlanDecisions(dependencies: ProjectPlanDecisionDependencies): ProjectPlanDecisions {
  const trace = (event: ProjectPlanTrace): void => {
    try { dependencies.trace?.(event); } catch { /* A trace never changes a decision's outcome. */ }
  };
  /** Traces a plan command that did not commit: the plan's typed refusal, or an unexpected failure by its code or class. */
  const notCommitted = (project: RegisteredProject, operation: string, operationId: string, error: unknown,
    counters?: Readonly<Record<string, number>>): void => {
    const refused = error instanceof ProjectPlanError;
    // Saving an unchanged outline is a no-op the human expects, not a problem.
    const expected = refused && error.code === "PLAN_OUTLINE_UNCHANGED";
    trace({ code: refused ? "PROJECT_PLAN_DECISION_REFUSED" : "PROJECT_PLAN_DECISION_FAILED", severity: expected ? "info" : refused ? "warning" : "error",
      outcome: refused ? "refused" : "failed", projectId: project.id, stage: `projectPlan:${operation}`, operationId,
      reasonCode: refused ? error.code : projectPlanFailureCode(error), ...(counters === undefined ? {} : { counters }) });
  };
  /** Runs one plan command and traces whether it committed, was refused with a typed reason, or failed. */
  const command = async <T extends { readonly action: string; readonly state: ProjectPlanState; readonly status?: string }>(
    project: RegisteredProject, operation: string, operationId: string, counters: Readonly<Record<string, number>>, run: () => Promise<T>): Promise<T> => {
    let result: T;
    try {
      result = await run();
    } catch (error) {
      notCommitted(project, operation, operationId, error, counters);
      throw error;
    }
    trace({ code: "PROJECT_PLAN_DECISION_COMMITTED", severity: "info", outcome: "succeeded", projectId: project.id,
      stage: `projectPlan:${operation}:${result.action}`, operationId,
      counters: { ...counters, planVersion: result.state.version, replayed: result.status === "deduplicated" ? 1 : 0 } });
    return result;
  };
  /** Posts a committed decision or edit as the human's message and wakes the Agent while its attention is pending. */
  const deliver = async (project: RegisteredProject, version: number, content: string | undefined, release: boolean, operationId?: string): Promise<void> => {
    if (content === undefined) return;
    const coordinates = { projectId: project.id, stage: "projectPlan:deliver", ...(operationId === undefined ? {} : { operationId }) };
    try {
      // One message per committed plan version, whichever path delivers it first.
      const messageId = await dependencies.postDecision(project, `project-plan-decision:${project.id}:${version}`, content);
      const pending = await dependencies.attention(project, messageId);
      if (pending && release) dependencies.wake(project, messageId, content);
      trace({ code: "PROJECT_PLAN_MESSAGE_DELIVERED", severity: "info", outcome: "succeeded", ...coordinates,
        counters: { planVersion: version, attentionPending: pending ? 1 : 0, agentWoken: pending && release ? 1 : 0 } });
    } catch (error) {
      // The plan change is committed; a retry or the next startup delivers its message.
      trace({ code: "PROJECT_PLAN_MESSAGE_DELIVERY_FAILED", severity: "error", outcome: "failed", ...coordinates, reasonCode: projectPlanFailureCode(error),
        counters: { planVersion: version } });
      throw error;
    }
  };
  return {
    async decideStage(project, input) {
      const headCommit = input.decision === "approve" ? await dependencies.headCommit(project.id) : undefined;
      const result = await command(project, input.decision === "approve" ? "approveStage" : "anotherRound", input.idempotencyKey,
        { expectedVersion: input.expectedVersion }, () => dependencies.commands.decideStage(dependencies.humanAuthority(project.id, input.idempotencyKey),
          { ...input, ...(headCommit === undefined ? {} : { headCommit }) }));
      // An extra human message would invalidate this turn's prepared conversation and
      // queue both a duplicate project decision and a human reply reconciliation.
      if (!result.inlineReplyId) {
        await deliver(project, result.state.version, projectPlanDecisionMessage(result.state), true, input.idempotencyKey);
      }
      return result.state;
    },
    async decideProposal(project, input) {
      const result = await command(project, input.decision === "accept" ? "acceptProposal" : "declineProposal", input.idempotencyKey,
        { expectedVersion: input.expectedVersion }, () => dependencies.commands.decideProposal(dependencies.humanAuthority(project.id, input.idempotencyKey), input));
      await deliver(project, result.state.version, projectPlanDecisionMessage(result.state), true, input.idempotencyKey);
      return result.state;
    },
    async completeTaskByDefault(project, input) {
      const result = await command(project, "taskByDefault", input.idempotencyKey, { expectedVersion: input.expectedVersion },
        () => dependencies.commands.completeTaskByDefault(dependencies.humanAuthority(project.id, input.idempotencyKey), input));
      await deliver(project, result.state.version, result.change, true, input.idempotencyKey);
      return result.state;
    },
    async edit(project, input) {
      const result = await command(project, "edit", input.idempotencyKey, { expectedVersion: input.expectedVersion, ...opCounters(input.ops) },
        () => dependencies.commands.edit(dependencies.humanAuthority(project.id, input.idempotencyKey), input));
      await deliver(project, result.state.version, result.change, true, input.idempotencyKey);
      return result.state;
    },
    async editOutline(project, input) {
      const authority = dependencies.humanAuthority(project.id, input.idempotencyKey);
      try {
        const result = await command(project, "outline", input.idempotencyKey, { expectedVersion: input.expectedVersion, outlineChars: input.text.length },
          () => dependencies.commands.editOutline(authority, input));
        await deliver(project, result.state.version, result.change, true, input.idempotencyKey);
        return { version: result.state.version };
      } catch (error) {
        if (!(error instanceof ProjectPlanError) || error.code !== "PLAN_OUTLINE_UNCHANGED") throw error;
        return { version: (await dependencies.commands.read(authority.tenantId, project.id))?.version ?? 0 };
      }
    },
    async applyApproval(project, approval, release) {
      const operationId = `approval:${approval.aggregateId}`;
      let applied: Awaited<ReturnType<typeof dependencies.commands.applyDecidedApproval>>;
      try {
        applied = await dependencies.commands.applyDecidedApproval(approval, dependencies.humanAuthority(project.id, operationId));
      } catch (error) {
        notCommitted(project, "approval", operationId, error);
        throw error;
      }
      if (applied === undefined) return false;
      trace({ code: "PROJECT_PLAN_DECISION_COMMITTED", severity: "info", outcome: "succeeded", projectId: project.id,
        stage: `projectPlan:approval:${applied.action}`, operationId, counters: { planVersion: applied.state.version } });
      await deliver(project, applied.state.version, projectPlanDecisionMessage(applied.state), release, operationId);
      return true;
    },
    async reconcile(project) {
      let delivered = 0;
      let committedReplies: ReadonlySet<string> | undefined;
      for (const event of await dependencies.planHistory(project.id)) {
        const { action, change, inlineReplyId } = event.payload;
        if (event.schema !== PROJECT_PLAN_EVENT_SCHEMA || typeof action !== "string") continue;
        // No reply means the submitting turn may have crashed after the plan commit.
        // Restore normal durable attention even for a final phase with no next idle wake.
        if (action === "stageApproved" && typeof inlineReplyId === "string") {
          committedReplies ??= await dependencies.committedReplyIds(project);
          if (committedReplies.has(inlineReplyId)) continue;
        }
        // A human edit carries its summary; a human decision's message is its decision line.
        const content = typeof change === "string" ? change
          : PROJECT_PLAN_HUMAN_DECISIONS.has(action) ? projectPlanDecisionMessage(replayProjectPlan([event])) : undefined;
        if (content === undefined) continue;
        await deliver(project, replayProjectPlan([event]).version, content, false);
        delivered += 1;
      }
      trace({ code: "PROJECT_PLAN_DECISIONS_RECONCILED", severity: "info", outcome: "succeeded", projectId: project.id,
        stage: "projectPlan:reconcile", counters: { delivered } });
      return delivered;
    },
  };
}
