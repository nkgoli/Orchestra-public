/**
 * ADR-311 plan commands behind the Agent's plan tools and the human's plan decisions. The
 * Agent drafts, edits, proposes and submits phases; only a human approves a phase or
 * accepts a proposal. A human-gated phase is parked as an exact `completeProjectStage`
 * approval, so the Agent can never decide its own phase (SelfApprovalError).
 */
import {
  ProjectPlanError,
  DEFAULT_ADJUSTABLE_LIMITS,
  limitAmount,
  oneShotReviewKey,
  canonicalize,
  decideProjectPlanStage,
  parseProjectPlanEditOps,
  projectPlanPhaseLabel,
  projectPlanActiveStageIds,
  projectPlanReviews,
  submitProjectPlanStage,
  type AdjustableLimitsPort,
  type ApprovalState,
  type CanonicalValue,
  type JsonObject,
  type ProjectPlanDefault,
  type ProjectPlanState,
  type ProjectJiraItem,
} from "../domain/index.js";
import { phaseProof } from "./project-plan-evidence.js";
import type { ClockPort } from "../ports/index.js";
import { ApprovalNotFoundError, type ApprovalService } from "./approval-service.js";
import { projectPlanAggregateId, type ProjectPlanAuthority, type ProjectPlanCommandResult, type ProjectPlanService } from "./project-plan-service.js";

/** The parked approval action that completes a human-gated phase. */
export const PROJECT_PLAN_STAGE_APPROVAL_KIND = "completeProjectStage";
/** Plan transitions that record a human decision; each is posted as the human's message and wakes the Agent once. */
export const PROJECT_PLAN_HUMAN_DECISIONS: ReadonlySet<string> = new Set(["stageApproved", "stageReturned", "proposalAccepted", "proposalDeclined"]);
/** A phase review waits for the human; nothing expires it on their behalf. ADR-327: one year by default, the human's approvalLifetimeDays. */

export interface ProjectPlanCommandDependencies {
  readonly plans: Pick<ProjectPlanService, "read" | "edit" | "editOutline" | "submitStage" | "decideStage" | "propose" | "decideProposal">;
  readonly approvals: Pick<ApprovalService, "request" | "load" | "decide" | "cancel">;
  readonly clock: ClockPort;
  readonly digest: (preimage: string) => string;
  readonly limits?: AdjustableLimitsPort;
  /** Check the persisted mode after the head lookup, immediately before consuming a phase approval. */
  readonly permitsPhaseDefault?: (projectId: string, oneShot: boolean) => Promise<boolean>;
}

/** Validates tool and route input, then records plan transitions and their parked approvals. */
export class ProjectPlanCommandService {
  readonly #dependencies: ProjectPlanCommandDependencies;

  /** Injects plan persistence, the Approval aggregate, time and hashing. */
  constructor(dependencies: ProjectPlanCommandDependencies) {
    this.#dependencies = dependencies;
  }

  /** The project's current plan, or undefined. */
  read(tenantId: string, projectId: string): Promise<ProjectPlanState | undefined> {
    return this.#dependencies.plans.read(tenantId, projectId);
  }

  /** The Agent's `plan_edit` or the human's edit: one atomic batch; version 0 creates the plan with Phase 0 active. */
  edit(authority: ProjectPlanAuthority, input: { readonly expectedVersion: unknown; readonly ops: unknown; readonly idempotencyKey: string }): Promise<ProjectPlanCommandResult> {
    return this.#dependencies.plans.edit({ expectedVersion: version(input.expectedVersion, true), ops: parseProjectPlanEditOps(input.ops),
      idempotencyKey: input.idempotencyKey }, authority);
  }

  /** The human's typed outline: the plan in a few lines, applied as one edit (ADR-312). */
  editOutline(authority: ProjectPlanAuthority, input: { readonly expectedVersion: unknown; readonly text: unknown; readonly idempotencyKey: string }): Promise<ProjectPlanCommandResult> {
    if (typeof input.text !== "string") throw new ProjectPlanError("PLAN_OUTLINE_INVALID");
    return this.#dependencies.plans.editOutline({ expectedVersion: version(input.expectedVersion, true), text: input.text,
      idempotencyKey: input.idempotencyKey }, authority);
  }

  /** The Agent's `plan_propose`: a change to an accepted plan that only the human can accept. */
  propose(authority: ProjectPlanAuthority, input: { readonly expectedVersion: unknown; readonly summary: unknown; readonly ops: unknown; readonly idempotencyKey: string }): Promise<ProjectPlanCommandResult> {
    if (typeof input.summary !== "string") throw new ProjectPlanError("PLAN_EDIT_INVALID");
    return this.#dependencies.plans.propose({ expectedVersion: version(input.expectedVersion), summary: input.summary,
      proposalId: `proposal-${this.#dependencies.digest(`${authority.projectId}\0${input.idempotencyKey}`).slice(0, 24)}`,
      ops: parseProjectPlanEditOps(input.ops), idempotencyKey: input.idempotencyKey }, authority);
  }

  /** The Agent's `submit_stage`: parks the human's approval for a human gate, or completes an `agent`-gated phase. */
  async submitStage(authority: ProjectPlanAuthority, input: {
    readonly expectedVersion: unknown; readonly stageId: unknown; readonly summary: unknown;
    readonly criteria: unknown; readonly artifacts: unknown; readonly idempotencyKey: string;
    /** Tasks filed under the phase that have not closed, counted from committed state by the caller. */
    readonly openWork?: number;
    readonly items?: readonly ProjectJiraItem[];
  }): Promise<ProjectPlanCommandResult> {
    const expectedVersion = version(input.expectedVersion);
    if (typeof input.stageId !== "string" || typeof input.summary !== "string" || !Array.isArray(input.criteria) ||
      !Array.isArray(input.artifacts)) throw new ProjectPlanError("PLAN_EDIT_INVALID");
    const plan = await this.read(authority.tenantId, authority.projectId);
    if (plan === undefined) throw new ProjectPlanError("PLAN_NOT_FOUND");
    const stage = plan.stages.find(({ id }) => id === input.stageId);
    if (stage === undefined) throw new ProjectPlanError("PLAN_STAGE_NOT_FOUND");
    const proof = plan.version === expectedVersion && (input.openWork ?? 0) === 0 &&
      projectPlanActiveStageIds(plan).includes(stage.id) && !stage.completion && !projectPlanReviews(plan).some(r => r.stageId === stage.id)
      ? phaseProof(stage, input.criteria, input.items ?? [], this.#dependencies.digest) : undefined;
    const command = { expectedVersion, ...(proof ? { proof } : {}), stageId: stage.id, summary: input.summary, criteria: input.criteria, artifacts: input.artifacts as string[],
      ...(input.openWork === undefined || input.openWork === 0 ? {} : { openWork: input.openWork }), idempotencyKey: input.idempotencyKey };
    if (stage.gate === "agent") return this.#dependencies.plans.submitStage(command, authority);
    const approvalId = `approval:plan:${this.#dependencies.digest(JSON.stringify([authority.projectId, stage.id, expectedVersion]))}`;
    let parked: ApprovalState | undefined;
    // A fresh submission is validated before anything is parked; a replay goes straight to its receipt.
    if (plan.version === expectedVersion) {
      submitProjectPlanStage(plan, { ...command, approvalId, actor: { kind: "agent", id: authority.actor.id }, at: this.#dependencies.clock.now() });
      parked = await this.#park(authority, plan, stage.id, approvalId, input.idempotencyKey);
    }
    try {
      return await this.#dependencies.plans.submitStage({ ...command, approvalId }, authority);
    } catch (error) {
      // A definite rejection leaves no orphaned approval behind.
      if (error instanceof ProjectPlanError && parked?.status === "PENDING" && parked.version === 1) {
        await this.#dependencies.approvals.cancel({ aggregateId: approvalId, expectedVersion: 1, reasonRef: `plan-submit-rejected:${error.code}`,
          idempotencyKey: `${input.idempotencyKey}:approval-cancel`, idempotencyFingerprint: this.#dependencies.digest(`${approvalId}\0${error.code}`) },
        authority).catch(() => undefined);
      }
      throw error;
    }
  }

  /** The human approves the submitted phase or asks for another round; the approval is decided first, then the plan. */
  async decideStage(authority: ProjectPlanAuthority, input: {
    readonly expectedVersion: number; readonly stageId: string; readonly approvalId: string;
    readonly decision: "approve" | "anotherRound"; readonly feedback?: string; readonly headCommit?: string;
    /** ADR-337: the human's default approves after their wait. */
    readonly byDefault?: ProjectPlanDefault;
    /** Service-only reply receipt for the active One shot submit_stage call. */
    readonly inlineReplyId?: string;
    readonly idempotencyKey: string;
  }): Promise<ProjectPlanCommandResult> {
    const approval = await this.#approval(authority, input.approvalId, input.stageId);
    const approvalKey = `${input.idempotencyKey}:approval`;
    const wanted = input.decision === "approve" ? "APPROVE_ONCE" : "REQUEST_CHANGES";
    const plan = {
      expectedVersion: input.expectedVersion, stageId: input.stageId, approvalId: input.approvalId, decision: input.decision,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      ...(input.headCommit === undefined ? {} : { headCommit: input.headCommit }),
      ...(input.byDefault === undefined ? {} : { byDefault: input.byDefault }),
      ...(input.byDefault?.oneShot && input.inlineReplyId && { inlineReplyId: input.inlineReplyId }),
      idempotencyKey: `${input.idempotencyKey}:plan`,
    };
    if (approval.status === "PENDING") {
      const current = await this.read(authority.tenantId, authority.projectId);
      if (current === undefined) throw new ProjectPlanError("PLAN_NOT_FOUND");
      if (current.version !== input.expectedVersion) throw new ProjectPlanError("PLAN_VERSION_CONFLICT");
      // Validate the plan decision before the approval is spent.
      decideProjectPlanStage(current, { ...plan, actor: planActor(authority), at: this.#dependencies.clock.now() });
      const decision = { aggregateId: approval.aggregateId, expectedVersion: approval.version,
        decision: input.decision === "approve" ? "approve" as const : "request_changes" as const, actionHash: approval.actionHash,
        ...(input.decision === "anotherRound" ? { changesRef: { type: "project_plan_feedback", id: input.idempotencyKey } } : {}),
        idempotencyKey: approvalKey };
      if (input.byDefault) {
        const immediate = input.byDefault.oneShot === true;
        const allowed = await this.#dependencies.permitsPhaseDefault?.(authority.projectId, immediate);
        if (allowed === false || (immediate && !allowed)) throw new ProjectPlanError("PLAN_HUMAN_DECISION_REQUIRED");
      }
      await this.#dependencies.approvals.decide({ ...decision, idempotencyFingerprint: this.#fingerprint(decision) }, authority);
    } else if (approval.status !== "DECIDED" || (approval.decisionIdempotencyKey !== approvalKey &&
      (approval.outcome !== wanted || input.byDefault?.oneShot))) {
      // A real click can win the race with a sweep. Even a matching outcome belongs to its original author.
      throw new ProjectPlanError("PLAN_REVIEW_NOT_PENDING");
    }
    return this.#dependencies.plans.decideStage(plan, authority);
  }

  /** Applies a phase approval decided through the generic approval command, or found decided at startup. */
  async applyDecidedApproval(approval: ApprovalState, authority: ProjectPlanAuthority): Promise<ProjectPlanCommandResult | undefined> {
    const action = approval.parkedAction;
    if (action["kind"] !== PROJECT_PLAN_STAGE_APPROVAL_KIND || approval.status !== "DECIDED" || approval.outcome === undefined ||
      approval.deciderId === undefined) return undefined;
    const plan = await this.read(approval.tenantId, approval.projectId);
    // ADR-359: several phases may wait for review; the approval names its own.
    const review = plan === undefined ? undefined : projectPlanReviews(plan).find(({ approvalId }) => approvalId === approval.aggregateId);
    if (plan === undefined || review === undefined) return undefined;
    const approve = approval.outcome === "APPROVE_ONCE";
    const automaticKey = oneShotReviewKey(approval.projectId, approval.aggregateId, this.#dependencies.digest);
    return this.#dependencies.plans.decideStage({
      expectedVersion: plan.version, stageId: review.stageId, approvalId: approval.aggregateId,
      decision: approve ? "approve" : "anotherRound",
      // A crash between the approval and plan writes must preserve automatic attribution.
      ...(approve && approval.decisionIdempotencyKey === `${automaticKey}:approval` ? { byDefault: { minutes: 0, oneShot: true as const } } : {}),
      ...(approve ? {} : { feedback: approval.outcome === "REQUEST_CHANGES" ? "Changes requested." : "Not approved; another round." }),
      idempotencyKey: `project-plan-approval:${approval.aggregateId}`,
    }, { ...authority, actor: { kind: "human", id: approval.deciderId } });
  }

  /** The human accepts or declines the Agent's pending proposal. */
  decideProposal(authority: ProjectPlanAuthority, input: {
    readonly expectedVersion: number; readonly proposalId: string; readonly decision: "accept" | "decline";
    readonly reason?: string;
    /** ADR-337: the human's default accepts after their wait. */
    readonly byDefault?: ProjectPlanDefault;
    readonly idempotencyKey: string;
  }): Promise<ProjectPlanCommandResult> {
    return this.#dependencies.plans.decideProposal({ expectedVersion: input.expectedVersion, proposalId: input.proposalId,
      decision: input.decision, ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.byDefault === undefined ? {} : { byDefault: input.byDefault }), idempotencyKey: input.idempotencyKey }, authority);
  }

  /** ADR-337: the human's default closes one of their tasks after their wait; the Agent continues on its own judgement. */
  completeTaskByDefault(authority: ProjectPlanAuthority, input: {
    readonly expectedVersion: number; readonly taskId: string; readonly byDefault: ProjectPlanDefault; readonly idempotencyKey: string;
  }): Promise<ProjectPlanCommandResult> {
    // Built here, not parsed: input never carries `byDefault`.
    return this.#dependencies.plans.edit({ expectedVersion: version(input.expectedVersion),
      ops: [{ op: "completeTask", taskId: input.taskId, byDefault: input.byDefault }], idempotencyKey: input.idempotencyKey }, authority);
  }

  /** Parks the exact phase completion for the human; the Agent is its requester and so can never decide it. */
  async #park(authority: ProjectPlanAuthority, plan: ProjectPlanState, stageId: string, approvalId: string, idempotencyKey: string): Promise<ApprovalState> {
    const label = projectPlanPhaseLabel(plan, stageId);
    const parkedAction: JsonObject = {
      kind: PROJECT_PLAN_STAGE_APPROVAL_KIND, planId: projectPlanAggregateId(plan.projectId), stageId, subject: `${label} is ready for review`,
      planVersion: plan.version + 1, requestedAction: stageId === plan.stages[0]?.id ? `Approve ${label} and accept the plan` : `Approve ${label}`,
      evidenceCoordinate: `project-plan:${plan.projectId}:${stageId}:${plan.version + 1}`,
    };
    const requestedAt = this.#dependencies.clock.now();
    const command = {
      aggregateId: approvalId, expectedVersion: 0, actionHash: `sha256:${this.#fingerprint(parkedAction)}`, parkedAction,
      resourceVersion: plan.version + 1, riskClass: "medium" as const, policyDecisionRef: "policy:project-plan-stage-gate:v1",
      requestedAt, expiresAt: new Date(Date.parse(requestedAt) + limitAmount(this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "approvalLifetimeDays")).toISOString(),
      timeoutOutcome: "pause" as const,
      idempotencyKey: `${idempotencyKey}:approval`,
    };
    // The fingerprint excludes request time, so a retried submission replays the same approval.
    const { requestedAt: _requestedAt, expiresAt: _expiresAt, ...stable } = command;
    return (await this.#dependencies.approvals.request({ ...command, idempotencyFingerprint: this.#fingerprint(stable as unknown as JsonObject) }, authority)).state;
  }

  /** Loads a phase approval of this project, hiding every other approval behind the same rejection. */
  async #approval(authority: ProjectPlanAuthority, approvalId: string, stageId: string): Promise<ApprovalState> {
    try {
      const approval = await this.#dependencies.approvals.load(authority.tenantId, approvalId);
      if (approval.projectId !== authority.projectId || approval.parkedAction["kind"] !== PROJECT_PLAN_STAGE_APPROVAL_KIND ||
        approval.parkedAction["stageId"] !== stageId) throw new ProjectPlanError("PLAN_REVIEW_NOT_PENDING");
      return approval;
    } catch (error) {
      if (error instanceof ApprovalNotFoundError) throw new ProjectPlanError("PLAN_REVIEW_NOT_PENDING");
      throw error;
    }
  }

  /** Canonical content hash for approval receipts. */
  #fingerprint(value: JsonObject | object): string {
    return this.#dependencies.digest(canonicalize(JSON.parse(JSON.stringify(value)) as CanonicalValue));
  }
}

/** The human decision recorded by a committed transition, posted as the human's message. */
export function projectPlanDecisionMessage(state: ProjectPlanState): string | undefined {
  return state.decisions.at(-1)?.text;
}

/** An expected plan version: zero only where it creates the plan. */
function version(value: unknown, mayCreate = false): number {
  if (!Number.isSafeInteger(value) || (value as number) < (mayCreate ? 0 : 1)) throw new ProjectPlanError("PLAN_VERSION_CONFLICT");
  return value as number;
}

/** The plan's view of an authenticated actor. */
function planActor(authority: ProjectPlanAuthority): { readonly kind: "human" | "agent"; readonly id: string } {
  return { kind: authority.actor.kind === "agent" ? "agent" : "human", id: authority.actor.id };
}

/**
 * DIAGNOSTICS.md: a stable reason for a plan step that failed unexpectedly. It is the error's
 * own code when it carries one, otherwise its class, and never its message text.
 */
export function projectPlanFailureCode(error: unknown): string {
  const failure = error as { readonly orchestraReasonCode?: unknown; readonly code?: unknown; readonly message?: unknown } | null;
  for (const value of [failure?.orchestraReasonCode, failure?.code, failure?.message]) {
    if (typeof value === "string" && /^[A-Z][A-Z0-9_]{2,63}$/u.test(value)) return value;
  }
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9]{2,40}$/u.test(error.name) ? `PLAN_STEP_${error.name.toUpperCase()}` : "PLAN_STEP_FAILED";
}
