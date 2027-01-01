/** Persists the shared project plan (ADR-311) with expected versions and idempotency receipts. The domain decides each transition; this service records it and never authors plan content. */
import {
  PROJECT_PLAN_AGGREGATE_TYPE,
  PROJECT_PLAN_EVENT_SCHEMA,
  ProjectPlanError,
  canonicalize,
  decideProjectPlanProposal,
  decideProjectPlanStage,
  editProjectPlan,
  projectPlanOutlineOps,
  projectPlanPayload,
  proposeProjectPlanChange,
  replayProjectPlan,
  submitProjectPlanStage,
  type ActorRef,
  type CanonicalValue,
  type CommittedDomainEvent,
  type ProjectPlanActor,
  type ProjectPlanCriterionCheck,
  type ProjectPlanProof,
  type ProjectPlanDefault,
  type ProjectPlanEditOp,
  type ProjectPlanState,
  type ProjectPlanTransition,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";

export interface ProjectPlanServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
}

/** The authenticated actor and project scope of one plan command. */
export interface ProjectPlanAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

interface ProjectPlanCommand {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface ProjectPlanCommandResult {
  readonly status: "appended" | "deduplicated";
  readonly action: string;
  readonly state: ProjectPlanState;
  /** What a human edit changed, for the Agent and the conversation. */
  readonly change?: string;
  /** The original turn's delivery receipt, preserved on a duplicate command. */
  readonly inlineReplyId?: string;
}

/** One plan per project, addressed by its project. */
export function projectPlanAggregateId(projectId: string): string {
  return `project-plan:${projectId}`;
}

/** Replays and records plan transitions for one project at a time. */
export class ProjectPlanService {
  readonly #dependencies: ProjectPlanServiceDependencies;

  /** Injects event persistence, authoritative time, event identities and command hashing. */
  constructor(dependencies: ProjectPlanServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** The project's current plan, or undefined when it has none. */
  async read(tenantId: string, projectId: string): Promise<ProjectPlanState | undefined> {
    const history = await this.#dependencies.events.loadAggregate({ tenantId, aggregateType: PROJECT_PLAN_AGGREGATE_TYPE,
      aggregateId: projectPlanAggregateId(projectId), limit: 1 });
    return history.length === 0 ? undefined : replayProjectPlan(history);
  }

  /** Creates the plan (expected version 0) or applies one atomic batch of edits. */
  async edit(command: ProjectPlanCommand & { readonly ops: readonly ProjectPlanEditOp[] }, authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult> {
    return this.#mutate("edit", command, authority, true, (current, actor, at) => editProjectPlan(current, {
      aggregateId: projectPlanAggregateId(authority.projectId), tenantId: authority.tenantId, projectId: authority.projectId,
      ops: command.ops, actor, at }));
  }

  /** Applies an outline as one edit against the expected version; a retry with the same text replays its receipt (ADR-312). */
  async editOutline(command: ProjectPlanCommand & { readonly text: string }, authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult> {
    return this.#mutate("outline", command, authority, true, (current, actor, at) => editProjectPlan(current, {
      aggregateId: projectPlanAggregateId(authority.projectId), tenantId: authority.tenantId, projectId: authority.projectId,
      ops: projectPlanOutlineOps(current, command.text), actor, at }));
  }

  /** Records the Agent's review of an active phase; `approvalId` names the parked approval for a human gate. */
  async submitStage(command: ProjectPlanCommand & {
    readonly stageId: string;
    readonly summary: string;
    readonly criteria: readonly ProjectPlanCriterionCheck[];
    readonly artifacts: readonly string[];
    readonly approvalId?: string;
    readonly openWork?: number;
    readonly proof?: ProjectPlanProof;
  }, authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult> {
    // Open work is observed at submission, so a replay after the work closes still returns the receipt.
    const { openWork: _observed, proof, ...fingerprint } = command;
    return this.#mutate("submitStage", command, authority, false, (current, actor, at) => submitProjectPlanStage(current!, {
      stageId: command.stageId, summary: command.summary, criteria: command.criteria, artifacts: command.artifacts,
      ...(proof ? { proof } : {}),
      ...(command.approvalId === undefined ? {} : { approvalId: command.approvalId }),
      ...(command.openWork === undefined ? {} : { openWork: command.openWork }), actor, at }), fingerprint);
  }

  /** Applies the human's decision on a submitted phase. */
  async decideStage(command: ProjectPlanCommand & {
    readonly stageId: string;
    readonly approvalId: string;
    readonly decision: "approve" | "anotherRound";
    readonly feedback?: string;
    readonly headCommit?: string;
    /** ADR-337: the human's default approves after their wait. */
    readonly byDefault?: ProjectPlanDefault;
    readonly inlineReplyId?: string;
  }, authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult> {
    // Head and delivery are observations at commit. A later sweep must replay the original
    // decision even if a merge occurred or the Manager's original turn has since ended.
    const { headCommit: _observed, inlineReplyId, ...fingerprint } = command;
    return this.#mutate("decideStage", command, authority, false, (current, actor, at) => {
      const decision = decideProjectPlanStage(current!, {
        stageId: command.stageId, approvalId: command.approvalId, decision: command.decision,
        ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
        ...(command.headCommit === undefined ? {} : { headCommit: command.headCommit }),
        ...(command.byDefault === undefined ? {} : { byDefault: command.byDefault }), actor, at });
      return decision.action === "stageApproved" && command.byDefault?.oneShot && inlineReplyId && /^[0-9a-f]{64}$/u.test(inlineReplyId)
        ? { ...decision, inlineReplyId } : decision;
    }, fingerprint);
  }

  /** Records an Agent-authored change to an accepted plan for the human to decide. */
  async propose(command: ProjectPlanCommand & { readonly proposalId: string; readonly summary: string; readonly ops: readonly ProjectPlanEditOp[] },
    authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult> {
    return this.#mutate("propose", command, authority, false, (current, actor, at) => proposeProjectPlanChange(current!, {
      proposalId: command.proposalId, summary: command.summary, ops: command.ops, actor, at }));
  }

  /** Applies or declines the pending proposal on the human's decision. */
  async decideProposal(command: ProjectPlanCommand & { readonly proposalId: string; readonly decision: "accept" | "decline"; readonly reason?: string;
    /** ADR-337: the human's default accepts after their wait. */
    readonly byDefault?: ProjectPlanDefault },
    authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult> {
    return this.#mutate("decideProposal", command, authority, false, (current, actor, at) => decideProjectPlanProposal(current!, {
      proposalId: command.proposalId, decision: command.decision, ...(command.reason === undefined ? {} : { reason: command.reason }),
      ...(command.byDefault === undefined ? {} : { byDefault: command.byDefault }), actor, at }));
  }

  /** Replays an exact committed command, requires the expected version, then appends the domain's transition. */
  async #mutate(kind: string, command: ProjectPlanCommand & object, authority: ProjectPlanAuthority, mayCreate: boolean,
    apply: (current: ProjectPlanState | undefined, actor: ProjectPlanActor, at: string) => ProjectPlanTransition,
    fingerprint: object = command): Promise<ProjectPlanCommandResult> {
    const actor = planActor(authority.actor);
    const aggregateId = projectPlanAggregateId(authority.projectId);
    const idempotencyFingerprint = this.#dependencies.digest(canonicalize(JSON.parse(JSON.stringify([kind, authority.projectId, fingerprint])) as CanonicalValue));
    const receipt = await this.#dependencies.events.readIdempotencyReceipt({ tenantId: authority.tenantId, aggregateType: PROJECT_PLAN_AGGREGATE_TYPE,
      aggregateId, idempotencyKey: command.idempotencyKey, idempotencyFingerprint });
    if (receipt.status === "idempotencyConflict") throw new ProjectPlanError("PLAN_IDEMPOTENCY_CONFLICT");
    if (receipt.status === "deduplicated") return committed("deduplicated", receipt.event);
    const current = await this.read(authority.tenantId, authority.projectId);
    if (current === undefined && !mayCreate) throw new ProjectPlanError("PLAN_NOT_FOUND");
    if (!Number.isSafeInteger(command.expectedVersion) || command.expectedVersion !== (current?.version ?? 0)) {
      throw new ProjectPlanError("PLAN_VERSION_CONFLICT");
    }
    const at = this.#dependencies.clock.now();
    const transition = apply(current, actor, at);
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey, idempotencyFingerprint, expectedVersion: transition.previousVersion,
      event: { id: this.#dependencies.eventIds.nextId(), schema: PROJECT_PLAN_EVENT_SCHEMA, tenantId: authority.tenantId,
        aggregateType: PROJECT_PLAN_AGGREGATE_TYPE, aggregateId, projectId: authority.projectId, occurredAt: at, actor: authority.actor,
        correlationId: authority.correlationId, classification: authority.classification, payload: projectPlanPayload(transition) },
    });
    if (append.status === "versionConflict") throw new ProjectPlanError("PLAN_VERSION_CONFLICT");
    if (append.status === "idempotencyConflict") throw new ProjectPlanError("PLAN_IDEMPOTENCY_CONFLICT");
    return append.status === "appended" ? { status: "appended", action: transition.action, state: transition.state,
      ...(transition.inlineReplyId === undefined ? {} : { inlineReplyId: transition.inlineReplyId }),
      ...(transition.change === undefined ? {} : { change: transition.change }) }
      : committed("deduplicated", append.event);
  }
}

/** Maps the authenticated actor to the plan's two parties. */
function planActor(actor: ActorRef): ProjectPlanActor {
  if (actor.kind === "agent") return { kind: "agent", id: actor.id };
  if (actor.kind === "human" || actor.kind === "user") return { kind: "human", id: actor.id };
  throw new ProjectPlanError("PLAN_ACTOR_INVALID");
}

/** The exact result of an already committed command. */
function committed(status: "deduplicated", event: CommittedDomainEvent): ProjectPlanCommandResult {
  const payload = event.payload as { readonly action?: unknown; readonly change?: unknown; readonly inlineReplyId?: unknown };
  return { status, action: String(payload.action), state: replayProjectPlan([event]),
    ...(payload.action === "stageApproved" && typeof payload.inlineReplyId === "string" && { inlineReplyId: payload.inlineReplyId }),
    ...(typeof payload.change === "string" ? { change: payload.change } : {}) };
}
