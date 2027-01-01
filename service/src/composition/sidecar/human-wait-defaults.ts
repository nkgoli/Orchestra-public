/**
 * ADR-337 composition: once a request has waited on the human for their wait (10 minutes by
 * default), the Agent's proposal goes ahead through the same decision path as the human's own
 * click: a phase review is approved, a plan change accepted, a takeover allowed, a question
 * answered and one of the human's tasks closed, each saying it was decided by default. Every
 * decision is idempotent under a key derived from its request, and a failed default is replayed
 * with its exact input by a later sweep, even after its request stops waiting: a decision that
 * committed before its message or wake-up failed only finishes delivering, and one the human
 * answered meanwhile is refused and left alone. Traces carry stable codes and counts only
 * (DIAGNOSTICS.md).
 */
import {
  ProjectPlanError,
  dueHumanWaits,
  humanWaitDeadlines,
  oneShotReviewKey,
  projectPlanReviews,
  type HumanWait,
  type HumanWaitKind,
  type ProjectPlanDefault,
  type ProjectPlanState,
  type RegisteredProject,
} from "../../domain/index.js";

/** What waits on the human in one project, read from committed state. */
export interface HumanWaitSnapshot {
  readonly plan?: ProjectPlanState;
  readonly waits: readonly HumanWait[];
  /** The current version of each Task with a takeover request. */
  readonly taskVersions: ReadonlyMap<string, number>;
  /** ADR-337: when the project last became active in this Orchestra run; the wait counts from then at the earliest. */
  readonly activeSince?: string;
}

export interface HumanWaitDefaultDependencies {
  readonly now: () => string;
  /** The human's wait in minutes (ADR-327 `humanWaitMinutes`). */
  readonly minutes: () => number;
  readonly snapshot: (project: RegisteredProject, reviewsOnly?: boolean) => Promise<HumanWaitSnapshot>;
  /** Content hash for request-derived idempotency keys. */
  readonly digest: (preimage: string) => string;
  readonly approveStage: (project: RegisteredProject, input: { readonly expectedVersion: number; readonly stageId: string;
    readonly approvalId: string; readonly idempotencyKey: string; readonly byDefault: ProjectPlanDefault; readonly inlineReplyId?: string }) => Promise<ProjectPlanState>;
  readonly acceptProposal: (project: RegisteredProject, input: { readonly expectedVersion: number; readonly proposalId: string;
    readonly idempotencyKey: string; readonly byDefault: ProjectPlanDefault }) => Promise<ProjectPlanState>;
  readonly closeTask: (project: RegisteredProject, input: { readonly expectedVersion: number; readonly taskId: string;
    readonly idempotencyKey: string; readonly byDefault: ProjectPlanDefault }) => Promise<ProjectPlanState>;
  readonly allowTakeover: (project: RegisteredProject, input: { readonly workItemId: string; readonly expectedVersion: number;
    readonly providerQuota?: true;
    readonly idempotencyKey: string; readonly byDefault: ProjectPlanDefault }) => Promise<unknown>;
  readonly answerQuestion: (project: RegisteredProject, input: { readonly questionId: string; readonly idempotencyKey: string;
    readonly byDefault: ProjectPlanDefault }) => Promise<unknown>;
  readonly trace?: (event: HumanWaitDefaultTrace) => void;
}

/** One default as operational evidence. */
export interface HumanWaitDefaultTrace {
  readonly code: "HUMAN_WAIT_DEFAULT_APPLIED" | "HUMAN_WAIT_DEFAULT_SKIPPED" | "HUMAN_WAIT_DEFAULT_FAILED";
  readonly severity: "info" | "warning" | "error";
  readonly outcome: "succeeded" | "refused" | "failed";
  readonly projectId: string;
  readonly stage: `humanWaitDefault:${HumanWaitKind}`;
  readonly operationId: string;
  readonly reasonCode?: string;
  readonly counters?: Readonly<Record<string, number>>;
}

export interface HumanWaitDefaults {
  /** A submission, resume or mode switch only processes immediate reviews. The timer also handles recovery. */
  sweep(project: RegisteredProject, options?: { readonly immediateOnly: true;
    readonly submission?: { readonly approvalId: string; readonly replyId: string } }): Promise<number>;
}

/** A refused or failed default is tried again after this long, so a stuck request does not fill the log. */
const RETRY_AFTER_MS = 5 * 60_000;

/** One default: its request and its decision path called with the exact input it was built with, so a retry replays the same decision. */
interface DefaultDecision {
  readonly projectId: string;
  readonly kind: HumanWaitKind;
  readonly id: string;
  readonly minutes: number;
  readonly decide: (project: RegisteredProject) => Promise<ProjectPlanState | undefined>;
}

/** Builds the sweep over the decision paths the human's own answers use. */
export function createHumanWaitDefaults(dependencies: HumanWaitDefaultDependencies): HumanWaitDefaults {
  // A refused or failed default's next try, kept only while its request is due or its delivery is unfinished.
  const retryAfter = new Map<string, { readonly projectId: string; readonly at: number }>();
  // A failed default may have committed its decision before its message or wake-up failed, and then its request no
  // longer waits; it is replayed until it is delivered or refused.
  const unfinished = new Map<string, DefaultDecision>();
  const trace = (event: HumanWaitDefaultTrace): void => {
    try { dependencies.trace?.(event); } catch { /* A trace never changes a default's outcome. */ }
  };
  /** Runs one default: a success or a refusal ends it, a failure keeps it for a later sweep. */
  const run = async (project: RegisteredProject, idempotencyKey: string, decision: DefaultDecision, now: string,
    retried: boolean): Promise<{ readonly applied: boolean; readonly state?: ProjectPlanState }> => {
    const stage = `humanWaitDefault:${decision.kind}` as const;
    try {
      const state = await decision.decide(project);
      retryAfter.delete(idempotencyKey);
      unfinished.delete(idempotencyKey);
      trace({ code: "HUMAN_WAIT_DEFAULT_APPLIED", severity: "info", outcome: "succeeded", projectId: project.id, stage,
        operationId: idempotencyKey, counters: { minutes: decision.minutes, retried: retried ? 1 : 0 } });
      return { applied: true, ...(state === undefined ? {} : { state }) };
    } catch (error) {
      // A mode change can legitimately win a race with head capture. A fresh One shot selection
      // must be able to proceed immediately. The scheduled sweep already bounds background retries.
      if (decision.minutes > 0) retryAfter.set(idempotencyKey, { projectId: project.id, at: Date.parse(now) + RETRY_AFTER_MS });
      const refused = isRefusal(error);
      if (refused) unfinished.delete(idempotencyKey); else unfinished.set(idempotencyKey, decision);
      // A refusal is usually the human's own answer arriving first, or a state that no longer allows the default.
      trace({ code: refused ? "HUMAN_WAIT_DEFAULT_SKIPPED" : "HUMAN_WAIT_DEFAULT_FAILED", severity: refused ? "warning" : "error",
        outcome: refused ? "refused" : "failed", projectId: project.id, stage, operationId: idempotencyKey, reasonCode: reasonCode(error) });
      return { applied: false };
    }
  };
  return {
    async sweep(project, options) {
      const minutes = dependencies.minutes();
      const byDefault = { minutes };
      const snapshot = await dependencies.snapshot(project, options?.immediateOnly);
      // Immediate decisions can originate during the snapshot read itself.
      const now = dependencies.now();
      let plan = snapshot.plan;
      const waitingUntil = (key: string) => retryAfter.get(key)?.at ?? 0;
      let applied = 0;
      let planDecided = false;
      const offered = new Set<string>();
      for (const wait of dueHumanWaits(humanWaitDeadlines(snapshot.waits, minutes, snapshot.activeSince), now)) {
        if (options?.immediateOnly && (!wait.immediate || wait.kind !== "review")) continue;
        const planVersion = plan?.version;
        // Plan keys carry the plan version, so a changed plan starts a fresh decision.
        const subject = wait.kind === "task" ? `${wait.id}\0${planVersion ?? 0}`
          : wait.kind === "takeover" ? `${wait.id}\0${snapshot.taskVersions.get(wait.id) ?? 0}` : wait.id;
        const idempotencyKey = wait.immediate && wait.kind === "review" ? oneShotReviewKey(project.id, wait.id, dependencies.digest)
          : `human-wait-default:${wait.kind}:${dependencies.digest(`${project.id}\0${subject}`).slice(0, 32)}`;
        offered.add(idempotencyKey);
        const planWait = wait.kind === "review" || wait.kind === "proposal" || wait.kind === "task";
        // Independent submitted phases can continue together. Each uses the version returned by
        // the preceding decision. Timed defaults still get one plan decision per fresh snapshot.
        if (planWait && planDecided && !wait.immediate) continue;
        if (waitingUntil(idempotencyKey) > Date.parse(now)) continue;
        let decide: DefaultDecision["decide"];
        if (wait.kind === "review" || wait.kind === "proposal" || wait.kind === "task") {
          const expectedVersion = planVersion;
          if (plan === undefined || expectedVersion === undefined) continue;
          // ADR-359: the waiting review this default answers; several phases may wait at once.
          const stageId = projectPlanReviews(plan).find(({ approvalId }) => approvalId === wait.id)?.stageId ?? "";
          decide = wait.kind === "review"
            ? (current) => dependencies.approveStage(current, { expectedVersion, stageId, approvalId: wait.id, idempotencyKey,
              ...(wait.immediate && options?.submission?.approvalId === wait.id && { inlineReplyId: options.submission.replyId }),
              byDefault: wait.immediate ? { minutes: 0, oneShot: true } : byDefault })
            : wait.kind === "proposal"
              ? (current) => dependencies.acceptProposal(current, { expectedVersion, proposalId: wait.id, idempotencyKey, byDefault })
              : (current) => dependencies.closeTask(current, { expectedVersion, taskId: wait.id, idempotencyKey, byDefault });
        } else if (wait.kind === "takeover") {
          const expectedVersion = snapshot.taskVersions.get(wait.id);
          if (expectedVersion === undefined) continue;
          decide = async (current) => {
            await dependencies.allowTakeover(current, { workItemId: wait.id, expectedVersion, idempotencyKey,
              ...(wait.immediate ? { providerQuota: true as const } : {}), byDefault });
            return undefined;
          };
        } else {
          decide = async (current) => {
            await dependencies.answerQuestion(current, { questionId: wait.id, idempotencyKey, byDefault });
            return undefined;
          };
        }
        const result = await run(project, idempotencyKey, { projectId: project.id, kind: wait.kind, id: wait.id,
          minutes: wait.immediate ? 0 : minutes, decide }, now, false);
        if (result.state) plan = result.state;
        if (result.applied) applied += 1;
        if (result.applied && planWait) planDecided = true;
      }
      if (options?.immediateOnly) return applied;
      // A failed default whose request no longer waits is replayed: a committed decision only finishes its message and
      // wake-up, and one that never committed is refused by the state that replaced it.
      const waiting = new Set(snapshot.waits.map((wait) => `${wait.kind}\0${wait.id}`));
      for (const [idempotencyKey, decision] of [...unfinished]) {
        if (decision.projectId !== project.id || offered.has(idempotencyKey)) continue;
        // Still waiting means the decision never committed, so the request is decided afresh once it is due.
        if (waiting.has(`${decision.kind}\0${decision.id}`)) {
          unfinished.delete(idempotencyKey);
          continue;
        }
        if (waitingUntil(idempotencyKey) > Date.parse(now)) continue;
        if ((await run(project, idempotencyKey, decision, now, true)).applied) applied += 1;
      }
      // A request that is no longer due and has nothing left to deliver needs no retry time.
      for (const [idempotencyKey, entry] of [...retryAfter]) {
        if (entry.projectId === project.id && !offered.has(idempotencyKey) && !unfinished.has(idempotencyKey)) retryAfter.delete(idempotencyKey);
      }
      return applied;
    },
  };
}

/** A typed refusal from a decision path: the plan's rule, or a 4xx envelope from a takeover or question. */
function isRefusal(error: unknown): boolean {
  if (error instanceof ProjectPlanError) return true;
  const status = (error as { readonly statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500;
}

/** The error's stable code, never its message text. */
function reasonCode(error: unknown): string {
  const failure = error as { readonly orchestraReasonCode?: unknown; readonly code?: unknown; readonly message?: unknown } | null;
  for (const value of [failure?.orchestraReasonCode, failure?.code, failure?.message]) {
    if (typeof value === "string" && /^[A-Z][A-Z0-9_]{2,63}$/u.test(value)) return value;
  }
  return "HUMAN_WAIT_DEFAULT_FAILED";
}
