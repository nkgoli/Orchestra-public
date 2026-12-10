/**
 * ADR-354 composition: research runs on the ordinary Task path. The run service records the
 * journal; this module adds what the sidecar owns — interrupting a paused run's live turn, starting
 * the same owner again for Resume and Finish, cancelling the Task for Stop, the time-limit sweep,
 * and bounded diagnostics with run and step coordinates only (DIAGNOSTICS.md: never claims,
 * sources, commands, paths or URLs). The executor gate is composed with the executor itself.
 */
import {
  RESEARCH_JOURNAL_PAGE,
  RESEARCH_RECENT_ENTRIES,
  ResearchRunService,
  researchJournalPageView,
  researchTaskContext,
  type ManagerCommandReceipt,
  type ResearchControlAction,
  type ResearchStepReceipt,
} from "../../application/index.js";
import { ResearchRunError, parseResearchStep, researchElapsedMs, type RegisteredProject, type ResearchSpecification, type WorkItemState } from "../../domain/index.js";
import type { ManagedWorkTaskContext, ManagerJiraAction, ResearchTaskContext } from "../../ports/index.js";
import type { AgentResearchBridge } from "../../transport/index.js";
import type { ResearchJournalPageView, ResearchRunControlReceiptView } from "@orchestra/schemas/wire/research-run";

export interface ResearchRunCompositionDependencies {
  readonly tenantId: string;
  readonly runs: ResearchRunService;
  readonly now: () => string;
  readonly digest: (value: string) => string;
  /** The Task as the human's authority reads it. */
  readonly read: (project: RegisteredProject, workItemId: string, sourceId: string) => Promise<WorkItemState | undefined>;
  /** Interrupts the Task's live turns under one key; returns how many it asked to stop. */
  readonly interrupt: (projectId: string, workItemId: string, key: string) => Promise<number>;
  /** True while a turn of the Task is running. */
  readonly running: (projectId: string, workItemId: string) => boolean;
  /** The receipts already committed under one control, for a retried click. */
  readonly receipts: (project: RegisteredProject, sourceId: string) => Promise<readonly ManagerCommandReceipt[]>;
  /** The retry preflight: the owner's turn has ended and its saved work is present. */
  readonly prepare: (project: RegisteredProject, state: WorkItemState) => Promise<void>;
  /** Applies Task actions as the human, keeping the Task's completion policy. */
  readonly apply: (project: RegisteredProject, sourceId: string, actions: readonly ManagerJiraAction[],
    responsibilityAssignmentId?: string) => Promise<readonly ManagerCommandReceipt[]>;
  /** Runs work shortly after, so a refused step's answer reaches the agent before its turn is interrupted. */
  readonly later: (run: () => Promise<unknown>) => void;
  /** Refreshes the project's views. */
  readonly invalidate: (projectId: string) => void;
  readonly trace?: (event: ResearchRunTrace) => void;
}

/** One lifecycle step as operational evidence. */
export interface ResearchRunTrace {
  readonly code: "RESEARCH_RUN_PAUSED" | "RESEARCH_RUN_RESUMED" | "RESEARCH_RUN_FINISH_REQUESTED" | "RESEARCH_RUN_STOPPED"
    | "RESEARCH_STEP_RECORDED" | "RESEARCH_STEP_REFUSED" | "RESEARCH_CONTROL_REFUSED";
  readonly severity: "info" | "warning";
  readonly outcome: "succeeded" | "refused";
  readonly projectId: string;
  readonly workItemId: string;
  readonly stage: string;
  readonly operationId?: string;
  readonly reasonCode?: string;
  readonly counters?: Readonly<Record<string, number>>;
}

export interface ResearchRuns {
  readonly bridge: AgentResearchBridge;
  /** One page of a research Task's journal for the app. */
  journal(project: RegisteredProject, workItemId: string, after: number): Promise<ResearchJournalPageView>;
  /** The human's Pause, Resume, Finish or Stop. */
  control(project: RegisteredProject, input: { readonly workItemId: string; readonly action: ResearchControlAction; readonly maxMinutes?: number;
    readonly maxAttempts?: number; readonly idempotencyKey: string; readonly subjectId: string; readonly correlationId: string }): Promise<ResearchRunControlReceiptView>;
  /** Where a research Task's run stands, for its turn's packet. */
  taskContext(task: Pick<ManagedWorkTaskContext, "workItemId" | "scope" | "executionContract">): Promise<ResearchTaskContext | undefined>;
  /** Pauses the given running research Tasks that reached their time limit; returns how many. */
  sweep(projectId: string, taskIds: readonly string[]): Promise<number>;
}

/** A typed refusal the route returns as its error envelope. */
function refusal(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** The reasons that describe the run's state rather than a malformed request. */
const STATE_REFUSALS = new Set(["RESEARCH_RUN_NOT_RUNNING", "RESEARCH_RUN_NOT_PAUSED", "RESEARCH_RUN_STOPPED", "RESEARCH_FINISH_ALREADY_REQUESTED",
  "RESEARCH_LIMIT_STILL_REACHED", "RESEARCH_IDEMPOTENCY_CONFLICT", "RESEARCH_RUN_BUSY", "RESEARCH_RUN_NOT_FOUND"]);

/** Builds research runs over the run service and the sidecar's Task controls. */
export function createResearchRuns(dependencies: ResearchRunCompositionDependencies): ResearchRuns {
  const { tenantId, runs } = dependencies;
  const trace = (event: ResearchRunTrace): void => {
    try { dependencies.trace?.(event); } catch { /* A trace never changes an outcome. */ }
  };
  const scopeOf = (projectId: string, taskId: string) => ({ tenantId, projectId, taskId });

  /** Starts the same owner again on the same Task, conversation and checkout, as the human (the token budget's Continue path). */
  const runAgain = async (project: RegisteredProject, state: WorkItemState, sourceId: string, clientRef: string): Promise<"resumed" | "running" | "notResumable"> => {
    if (dependencies.running(project.id, state.id)) return "running";
    const prior = (await dependencies.receipts(project, sourceId)).find((receipt) => receipt.clientRef === clientRef);
    if (prior !== undefined) return prior.status === "committed" ? "resumed" : "notResumable";
    const contract = state.executionContract;
    const owner = state.assignments.findLast((assignment) => assignment.active)?.owner;
    if (contract === undefined || state.planTask === undefined || owner?.kind !== "agent" || state.lifecycle !== "IN_PROGRESS" ||
      state.reconciliationRequired || state.waitKind !== "NONE") return "notResumable";
    try { await dependencies.prepare(project, state); } catch { return "notResumable"; }
    const receipts = await dependencies.apply(project, sourceId, [{ ...contract, clientRef, action: "handover", workItemId: state.id,
      expectedVersion: state.version, agentId: owner.id, kind: state.kind, taskAction: contract.action,
      reason: clientRef === "research-finish" ? "The human asked to finish this research run." : "The human resumed this research run." } as unknown as ManagerJiraAction],
    `responsibility:${state.id}:${owner.id}:${clientRef}:${sourceId}`);
    return receipts.some((receipt) => receipt.status === "committed") ? "resumed" : "notResumable";
  };

  /** Cancels the Task and settles it, as the human; the journal and the candidates' commits stay. */
  const cancel = async (project: RegisteredProject, state: WorkItemState, sourceId: string): Promise<void> => {
    const prior = await dependencies.receipts(project, sourceId);
    const reason = "The human stopped this research run.";
    if (!prior.some((receipt) => receipt.clientRef === "research-stop" && receipt.status === "committed")) {
      const [receipt] = await dependencies.apply(project, sourceId, [{ clientRef: "research-stop", action: "cancel", workItemId: state.id,
        expectedVersion: state.version, effectsReconciled: true, reason } as unknown as ManagerJiraAction]);
      if (receipt?.status !== "committed") throw refusal(receipt?.reasonCode ?? "RESEARCH_RUN_STOP_REFUSED", 409);
    }
    const cancelled = await dependencies.read(project, state.id, sourceId);
    if (cancelled?.lifecycle === "CANCELLED" && !prior.some((receipt) => receipt.clientRef === "research-stop-settle" && receipt.status === "committed")) {
      await dependencies.apply(project, sourceId, [{ clientRef: "research-stop-settle", action: "close", workItemId: state.id,
        expectedVersion: cancelled.version, downstreamAcknowledged: true, reason } as unknown as ManagerJiraAction]);
    }
  };

  const bridge: AgentResearchBridge = {
    async record({ projectId, taskId, agentId, attemptId, specification, step, idempotencyKey }) {
      const scope = scopeOf(projectId, taskId);
      const coordinates = { projectId, workItemId: taskId, operationId: attemptId };
      const parsed = (() => {
        try { return parseResearchStep(step); } catch (error) {
          trace({ code: "RESEARCH_STEP_REFUSED", severity: "warning", outcome: "refused", ...coordinates, stage: "researchStep:parse",
            reasonCode: error instanceof ResearchRunError ? error.code : "RESEARCH_STEP_INVALID" });
          throw error;
        }
      })();
      const authority = { actor: { kind: "agent", id: agentId, agentAttemptId: attemptId }, correlationId: `correlation:research:${attemptId}`, classification: ["internal"] };
      await runs.ensureStarted(scope, specification, authority);
      let receipt: ResearchStepReceipt;
      try {
        receipt = await runs.record(scope, { step: parsed, idempotencyKey }, authority);
      } catch (error) {
        const code = error instanceof ResearchRunError ? error.code : "RESEARCH_STEP_FAILED";
        trace({ code: "RESEARCH_STEP_REFUSED", severity: "warning", outcome: "refused", ...coordinates, stage: `researchStep:${parsed.kind}`, reasonCode: code });
        if (error instanceof ResearchRunError && error.pause !== undefined) {
          trace({ code: "RESEARCH_RUN_PAUSED", severity: "info", outcome: "succeeded", ...coordinates, stage: "researchRun:pause", reasonCode: code });
          dependencies.invalidate(projectId);
          dependencies.later(() => dependencies.interrupt(projectId, taskId, `research-limit:${taskId}:${attemptId}`));
        }
        throw error;
      }
      trace({ code: "RESEARCH_STEP_RECORDED", severity: "info", outcome: "succeeded", ...coordinates, stage: `researchStep:${receipt.entry.kind}`,
        counters: { step: receipt.entry.step, attempts: receipt.state.attempts, findings: receipt.state.findings } });
      if (receipt.pausedAt !== undefined) {
        trace({ code: "RESEARCH_RUN_PAUSED", severity: "info", outcome: "succeeded", ...coordinates, stage: "researchRun:pause", reasonCode: "RESEARCH_TIME_LIMIT_REACHED" });
        dependencies.later(() => dependencies.interrupt(projectId, taskId, `research-limit:${taskId}:${receipt.entry.step}`));
      }
      dependencies.invalidate(projectId);
      return agentReceipt(receipt, dependencies.now());
    },
    async context({ projectId, taskId, specification, part }) {
      const scope = scopeOf(projectId, taskId);
      if (part === 0) {
        const recent = await runs.recent(scope, RESEARCH_RECENT_ENTRIES);
        const run = researchTaskContext(specification, recent?.state, dependencies.now());
        return { section: "research", part: 0, partCount: 1 + Math.ceil(run.cursor / RESEARCH_JOURNAL_PAGE), value: {
          run, recentEntries: recent?.entries ?? [],
          pages: `Part N (1 or more) is the journal's page N, ${RESEARCH_JOURNAL_PAGE} entries each, oldest first.`,
        } };
      }
      const page = await runs.page(scope, (part - 1) * RESEARCH_JOURNAL_PAGE, RESEARCH_JOURNAL_PAGE);
      const cursor = page?.state.version ?? 0;
      if (page === undefined || page.entries.length === 0) throw new ResearchRunError("TASK_CONTEXT_PART_INVALID");
      return { section: "research", part, partCount: 1 + Math.ceil(cursor / RESEARCH_JOURNAL_PAGE), value: { entries: page.entries } };
    },
  };

  return {
    bridge,
    async journal(project, workItemId, after) {
      const state = await dependencies.read(project, workItemId, `research-journal:${workItemId}`);
      if (state?.executionContract?.research === undefined || state.projectId !== project.id) throw refusal("RESEARCH_RUN_NOT_FOUND", 404);
      let page;
      try { page = await runs.page(scopeOf(project.id, workItemId), after); }
      catch (error) { throw error instanceof ResearchRunError ? refusal(error.code, 400) : error; }
      return page === undefined ? { workItemId, runVersion: 0, total: 0, questions: [], entries: [] }
        : researchJournalPageView(workItemId, page) as unknown as ResearchJournalPageView;
    },
    async control(project, input) {
      const sourceId = `research-control:${dependencies.digest(`${project.id}\0${input.workItemId}\0${input.idempotencyKey}`).slice(0, 32)}`;
      const coordinates = { projectId: project.id, workItemId: input.workItemId, operationId: input.idempotencyKey, stage: `researchRun:${input.action}` };
      const refuse = (code: string, statusCode: number): Error => {
        trace({ code: "RESEARCH_CONTROL_REFUSED", severity: "warning", outcome: "refused", ...coordinates, reasonCode: code });
        return refusal(code, statusCode);
      };
      const state = await dependencies.read(project, input.workItemId, sourceId);
      if (state?.executionContract?.research === undefined || state.projectId !== project.id) throw refuse("RESEARCH_RUN_NOT_FOUND", 404);
      const settled = state.lifecycle === "VERIFYING" || state.lifecycle === "CLOSED" || state.lifecycle === "CANCELLED";
      if (settled || (input.action !== "stop" && state.lifecycle !== "IN_PROGRESS")) throw refuse("RESEARCH_RUN_NOT_ACTIVE", 409);
      const scope = scopeOf(project.id, input.workItemId);
      const authority = { actor: { kind: "user", id: input.subjectId }, correlationId: input.correlationId, classification: ["internal"] };
      let run = await runs.read(scope);
      if (run !== undefined || input.action !== "stop") {
        try {
          run = (await runs.control(scope, { action: input.action, idempotencyKey: input.idempotencyKey,
            ...(input.maxMinutes === undefined ? {} : { maxMinutes: input.maxMinutes }),
            ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }) }, authority)).state;
        } catch (error) {
          if (error instanceof ResearchRunError) throw refuse(error.code, STATE_REFUSALS.has(error.code) ? 409 : 400);
          throw error;
        }
      }
      let resume: ResearchRunControlReceiptView["resume"];
      if (input.action === "pause" || input.action === "stop") await dependencies.interrupt(project.id, input.workItemId, `research-${input.action}:${sourceId}`);
      if (input.action === "resume") resume = await runAgain(project, state, sourceId, "research-resume");
      // A running owner learns of Finish at its next step; an idle one starts again with the instruction to wrap up.
      if (input.action === "finish") resume = await runAgain(project, state, sourceId, "research-finish");
      if (input.action === "stop") await cancel(project, state, sourceId);
      trace({ code: input.action === "pause" ? "RESEARCH_RUN_PAUSED" : input.action === "resume" ? "RESEARCH_RUN_RESUMED"
        : input.action === "finish" ? "RESEARCH_RUN_FINISH_REQUESTED" : "RESEARCH_RUN_STOPPED", severity: "info", outcome: "succeeded", ...coordinates,
        ...(input.action === "pause" ? { reasonCode: "human" } : {}), counters: { runVersion: run?.version ?? 0 } });
      dependencies.invalidate(project.id);
      return { workItemId: input.workItemId, action: input.action, runVersion: run?.version ?? 0, status: run?.status ?? "stopped",
        finishRequested: run?.finishRequested ?? false, ...(resume === undefined ? {} : { resume }) };
    },
    async taskContext(task) {
      const specification: ResearchSpecification | undefined = task.executionContract?.research;
      if (specification === undefined) return undefined;
      return researchTaskContext(specification, await runs.read(scopeOf(task.scope.projectId, task.workItemId)), dependencies.now());
    },
    async sweep(projectId, taskIds) {
      let paused = 0;
      for (const taskId of taskIds) {
        const state = await runs.pauseAtTimeLimit(scopeOf(projectId, taskId));
        if (state === undefined) continue;
        paused++;
        trace({ code: "RESEARCH_RUN_PAUSED", severity: "info", outcome: "succeeded", projectId, workItemId: taskId, stage: "researchRun:pause",
          reasonCode: "RESEARCH_TIME_LIMIT_REACHED", counters: { runVersion: state.version } });
        await dependencies.interrupt(projectId, taskId, `research-limit:${taskId}:${state.version}`);
      }
      if (paused > 0) dependencies.invalidate(projectId);
      return paused;
    },
  };
}

/** What the agent learns from a recorded step: its number, the comparison, where the run stands, and what to do when it paused or must finish. */
function agentReceipt(receipt: ResearchStepReceipt, now: string) {
  const { entry, state } = receipt;
  const instruction = receipt.pausedAt === "timeLimit"
    ? "The run reached its time limit and is now paused; everything recorded is saved. Stop here: the human can resume it with more time or ask you to finish."
    : state.finishRequested
      ? "The human asked you to finish: start no new attempts, record any result you already have, then submit your current findings with notify_completion."
      : undefined;
  return {
    status: receipt.status === "appended" ? "recorded" : "alreadyRecorded", step: entry.step, kind: entry.kind,
    ...(entry.kind === "brief" ? { version: entry.version } : {}),
    ...(entry.kind === "evaluator" || entry.kind === "attempt" ? { series: entry.series } : {}),
    ...(entry.kind === "result" ? { series: entry.series, comparison: entry.comparison, elapsedMs: entry.elapsedMs,
      ...(entry.value === undefined ? {} : { value: entry.value }), ...(entry.ineligible === undefined ? {} : { ineligible: entry.ineligible }) } : {}),
    run: {
      status: state.status, finishRequested: state.finishRequested,
      attempts: { used: state.attempts, limit: state.maxAttempts },
      minutes: { used: Math.floor(researchElapsedMs(state, now) / 60_000), limit: state.maxMinutes },
      ...(state.baseline === undefined ? {} : { baseline: state.baseline.value }),
      ...(state.best === undefined || state.evaluator === undefined ? {} : { best: { metric: state.evaluator.metric, value: state.best.value,
        attempt: state.best.attempt, ...(state.best.revision === undefined ? {} : { revision: state.best.revision }) } }),
    },
    ...(instruction === undefined ? {} : { instruction }),
  };
}
