/**
 * ADR-354: records research runs in the event store with idempotency receipts, and projects the
 * card, journal pages and the summary a research Task's turn carries. The domain validates each
 * step and comparison; this service records them and never chooses a step.
 */
import {
  RESEARCH_RUN_AGGREGATE_TYPE,
  RESEARCH_RUN_EVENT_SCHEMA,
  ResearchRunError,
  pauseResearchRun,
  recordResearchStep,
  replayResearchRun,
  requestResearchFinish,
  researchElapsedMs,
  researchJournalEntry,
  researchRunAggregateId,
  researchRunPayload,
  researchTimeLimitReached,
  resumeResearchRun,
  startResearchRun,
  stopResearchRun,
  type ActorRef,
  type CommittedDomainEvent,
  type ResearchActor,
  type ResearchJournalEntry,
  type ResearchPauseReason,
  type ResearchRunState,
  type ResearchRunTransition,
  type ResearchSpecification,
  type ResearchStepInput,
  type ProjectJiraItem,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort, ResearchTaskContext } from "../ports/index.js";

export interface ResearchRunServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
}

/** The project and Task one run belongs to. */
export interface ResearchRunScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId: string;
}

/** Who records an event on the run, and its correlation and classification. */
export interface ResearchRunAuthority {
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

/** A recorded step, and the limit that paused the run right after it when one did. */
export interface ResearchStepReceipt {
  readonly status: "appended" | "deduplicated";
  readonly entry: ResearchJournalEntry;
  readonly state: ResearchRunState;
  readonly pausedAt?: ResearchPauseReason;
}

export type ResearchControlAction = "pause" | "resume" | "finish" | "stop";

/** One page of the journal, oldest first. */
export interface ResearchJournalPage {
  readonly state: ResearchRunState;
  readonly entries: readonly ResearchJournalEntry[];
  readonly nextAfter?: number;
}

/** How many entries a page carries, and how many recent ones a summary shows. */
export const RESEARCH_JOURNAL_PAGE = 25;
export const RESEARCH_RECENT_ENTRIES = 12;

const SYSTEM: ActorRef = { kind: "system", id: "orchestra" };

/** Records and reads research runs. */
export class ResearchRunService {
  readonly #dependencies: ResearchRunServiceDependencies;

  /** Injects event persistence, authoritative time, event identities and command hashing. */
  constructor(dependencies: ResearchRunServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** The run's current summary, or undefined before its Task first runs. */
  async read(scope: ResearchRunScope): Promise<ResearchRunState | undefined> {
    const latest = await this.#dependencies.events.loadAggregate({ ...this.#aggregate(scope), limit: 1 });
    return latest.length === 0 ? undefined : replayResearchRun(latest);
  }

  /** The run with its newest entries, oldest first. */
  async recent(scope: ResearchRunScope, count = RESEARCH_RECENT_ENTRIES): Promise<ResearchJournalPage | undefined> {
    const events = await this.#dependencies.events.loadAggregate({ ...this.#aggregate(scope), limit: Math.max(1, Math.min(count, 100)) });
    return events.length === 0 ? undefined : { state: replayResearchRun(events.slice(-1)), entries: events.map(researchJournalEntry) };
  }

  /** One page of entries after a step, oldest first. */
  async page(scope: ResearchRunScope, after = 0, size = RESEARCH_JOURNAL_PAGE): Promise<ResearchJournalPage | undefined> {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(size) || size < 1 || size > 100) throw new ResearchRunError("RESEARCH_JOURNAL_PAGE_INVALID");
    const state = await this.read(scope);
    if (state === undefined) return undefined;
    if (after >= state.version) return { state, entries: [] };
    const events = await this.#dependencies.events.loadAggregate({ ...this.#aggregate(scope), afterSequence: after });
    const entries = events.slice(0, size).map(researchJournalEntry);
    const last = entries.at(-1)?.step;
    return { state, entries, ...(last !== undefined && last < state.version ? { nextAfter: last } : {}) };
  }

  /** Starts the run when its Task first runs; later calls return the run as it is. */
  async ensureStarted(scope: ResearchRunScope, specification: ResearchSpecification, authority: ResearchRunAuthority): Promise<ResearchRunState> {
    const current = await this.read(scope);
    if (current !== undefined) return current;
    const transition = startResearchRun({ aggregateId: researchRunAggregateId(scope.projectId, scope.taskId), tenantId: scope.tenantId,
      projectId: scope.projectId, taskId: scope.taskId, specification, actor: researchActor(authority.actor), at: this.#dependencies.clock.now() });
    const append = await this.#append(scope, transition, `research-start:${scope.taskId}`, ["start", scope.taskId], authority);
    if (append.status === "versionConflict") {
      const started = await this.read(scope);
      if (started !== undefined) return started;
    }
    if (append.status !== "appended" && append.status !== "deduplicated") throw new ResearchRunError("RESEARCH_RUN_BUSY");
    return append.status === "appended" ? transition.state : replayResearchRun([append.event]);
  }

  /**
   * Records one step by the run's owner. A step that would start an attempt past a limit pauses
   * the run and is refused; any other step past the time limit is kept and then pauses the run.
   */
  async record(scope: ResearchRunScope, input: { readonly step: ResearchStepInput; readonly idempotencyKey: string },
    authority: ResearchRunAuthority): Promise<ResearchStepReceipt> {
    const fingerprint = this.#fingerprint(["step", scope.taskId, input.step]);
    const prior = await this.#receipt(scope, input.idempotencyKey, fingerprint);
    if (prior !== undefined) return { status: "deduplicated", entry: researchJournalEntry(prior), state: replayResearchRun([prior]) };
    for (let tries = 0; tries < 3; tries++) {
      const current = await this.read(scope);
      if (current === undefined) throw new ResearchRunError("RESEARCH_RUN_NOT_FOUND");
      const at = this.#dependencies.clock.now();
      let transition: ResearchRunTransition;
      try {
        transition = recordResearchStep(current, { step: input.step, actor: researchActor(authority.actor), at });
      } catch (error) {
        if (error instanceof ResearchRunError && error.pause !== undefined) await this.#pause(scope, current, error.pause, authority, at);
        throw error;
      }
      const append = await this.#append(scope, transition, input.idempotencyKey, ["step", scope.taskId, input.step], authority, fingerprint);
      if (append.status === "versionConflict") continue;
      if (append.status === "idempotencyConflict") throw new ResearchRunError("RESEARCH_IDEMPOTENCY_CONFLICT");
      if (append.status === "deduplicated") return { status: "deduplicated", entry: researchJournalEntry(append.event), state: replayResearchRun([append.event]) };
      if (researchTimeLimitReached(transition.state, at)) {
        const paused = await this.#pause(scope, transition.state, "timeLimit", authority, at);
        return { status: "appended", entry: transition.entry, state: paused ?? transition.state, pausedAt: "timeLimit" };
      }
      return { status: "appended", entry: transition.entry, state: transition.state };
    }
    throw new ResearchRunError("RESEARCH_RUN_BUSY");
  }

  /** Applies the human's Pause, Resume, Finish or Stop to the run. */
  async control(scope: ResearchRunScope, input: { readonly action: ResearchControlAction; readonly maxMinutes?: number; readonly maxAttempts?: number;
    readonly idempotencyKey: string }, authority: ResearchRunAuthority): Promise<{ readonly status: "appended" | "deduplicated"; readonly state: ResearchRunState }> {
    const fingerprint = this.#fingerprint(["control", scope.taskId, input.action, input.maxMinutes ?? null, input.maxAttempts ?? null]);
    const prior = await this.#receipt(scope, input.idempotencyKey, fingerprint);
    if (prior !== undefined) return { status: "deduplicated", state: replayResearchRun([prior]) };
    for (let tries = 0; tries < 3; tries++) {
      const current = await this.read(scope);
      if (current === undefined) throw new ResearchRunError("RESEARCH_RUN_NOT_FOUND");
      const actor = researchActor(authority.actor), at = this.#dependencies.clock.now();
      const transition = input.action === "pause" ? pauseResearchRun(current, { reason: "human", actor, at })
        : input.action === "resume" ? resumeResearchRun(current, { ...(input.maxMinutes === undefined ? {} : { maxMinutes: input.maxMinutes }),
          ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }), actor, at })
          : input.action === "finish" ? requestResearchFinish(current, { actor, at }) : stopResearchRun(current, { actor, at });
      const append = await this.#append(scope, transition, input.idempotencyKey, [], authority, fingerprint);
      if (append.status === "versionConflict") continue;
      if (append.status === "idempotencyConflict") throw new ResearchRunError("RESEARCH_IDEMPOTENCY_CONFLICT");
      return append.status === "appended" ? { status: "appended", state: transition.state } : { status: "deduplicated", state: replayResearchRun([append.event]) };
    }
    throw new ResearchRunError("RESEARCH_RUN_BUSY");
  }

  /** Pauses a run that has reached its time limit; undefined when it had not, or another change came first. */
  async pauseAtTimeLimit(scope: ResearchRunScope): Promise<ResearchRunState | undefined> {
    const current = await this.read(scope);
    const at = this.#dependencies.clock.now();
    if (current === undefined || !researchTimeLimitReached(current, at)) return undefined;
    return this.#pause(scope, current, "timeLimit", { actor: SYSTEM, correlationId: `correlation:research-limit:${scope.taskId}`, classification: ["internal"] }, at);
  }

  /** Appends a pause at a limit; a concurrent change wins and the pause is left for the next check. */
  async #pause(scope: ResearchRunScope, current: ResearchRunState, reason: ResearchPauseReason, authority: ResearchRunAuthority,
    at: string): Promise<ResearchRunState | undefined> {
    if (current.status !== "running") return undefined;
    const transition = pauseResearchRun(current, { reason, actor: { kind: "system", id: SYSTEM.id }, at });
    const append = await this.#append(scope, transition, `research-pause:${scope.taskId}:${current.version}`, ["pause", scope.taskId, current.version, reason],
      { ...authority, actor: SYSTEM });
    return append.status === "appended" ? transition.state : append.status === "deduplicated" ? replayResearchRun([append.event]) : undefined;
  }

  /** Appends one transition under its key and expected version. */
  async #append(scope: ResearchRunScope, transition: ResearchRunTransition, idempotencyKey: string, command: readonly unknown[],
    authority: ResearchRunAuthority, fingerprint = this.#fingerprint(command)) {
    return this.#dependencies.events.append({
      idempotencyKey, idempotencyFingerprint: fingerprint, expectedVersion: transition.previousVersion,
      event: { id: this.#dependencies.eventIds.nextId(), schema: RESEARCH_RUN_EVENT_SCHEMA, tenantId: scope.tenantId, aggregateType: RESEARCH_RUN_AGGREGATE_TYPE,
        aggregateId: researchRunAggregateId(scope.projectId, scope.taskId), projectId: scope.projectId, occurredAt: transition.entry.at,
        actor: authority.actor, correlationId: authority.correlationId, classification: [...authority.classification], payload: researchRunPayload(transition) },
    });
  }

  /** The committed event of a replayed command, or undefined when it is new. */
  async #receipt(scope: ResearchRunScope, idempotencyKey: string, fingerprint: string): Promise<CommittedDomainEvent | undefined> {
    const receipt = await this.#dependencies.events.readIdempotencyReceipt({ ...this.#aggregate(scope), idempotencyKey, idempotencyFingerprint: fingerprint });
    if (receipt.status === "idempotencyConflict") throw new ResearchRunError("RESEARCH_IDEMPOTENCY_CONFLICT");
    return receipt.status === "deduplicated" ? receipt.event : undefined;
  }

  /** A command's fingerprint from its canonical form; measured values keep their decimals. */
  #fingerprint(command: readonly unknown[]): string {
    return this.#dependencies.digest(canonicalJson(JSON.parse(JSON.stringify(command)) as unknown));
  }

  /** The aggregate coordinates of a run. */
  #aggregate(scope: ResearchRunScope) {
    return { tenantId: scope.tenantId, aggregateType: RESEARCH_RUN_AGGREGATE_TYPE, aggregateId: researchRunAggregateId(scope.projectId, scope.taskId) };
  }
}

/** JSON with sorted object keys, so equal commands hash equally whatever their key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Maps the authenticated actor to who recorded an entry. */
function researchActor(actor: ActorRef): ResearchActor {
  if (actor.kind === "agent") return { kind: "agent", id: actor.id };
  if (actor.kind === "human" || actor.kind === "user") return { kind: "human", id: actor.id };
  return { kind: "system", id: actor.id };
}

/** The research Task as the card needs it from the Work projection. */
export interface ResearchCardTask {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly state: string;
  readonly research: ResearchSpecification;
  readonly sourceMessageId?: string;
  readonly owner?: { readonly id: string; readonly label: string };
}

/** The card one research Task shows in main chat. Time stops when the Task stops running. */
export function researchRunCard(task: ResearchCardTask, run: ResearchRunState | undefined, now: string, settledAt?: string) {
  const settled = task.state === "VERIFYING" || task.state === "CLOSED" || task.state === "CANCELLED";
  const status = task.state === "CANCELLED" ? "stopped" : task.state === "CLOSED" ? "done" : task.state === "VERIFYING" ? "submitted"
    : run === undefined ? "starting" : run.status === "stopped" ? "stopped" : run.status === "paused" ? "paused"
      : run.finishRequested ? "finishing" : "running";
  const live = !settled && status !== "stopped";
  const until = settled && settledAt !== undefined && run !== undefined && Date.parse(settledAt) < Date.parse(now) ? settledAt : now;
  const count = (value: string) => run?.questions.filter(({ status: question }) => question === value).length ?? 0;
  return {
    workItemId: task.id, taskVersion: task.version, ...(task.sourceMessageId === undefined ? {} : { sourceMessageId: task.sourceMessageId }),
    title: clip(task.title, 160), objective: task.research.objective, method: task.research.method,
    ...(task.owner === undefined ? {} : { owner: task.owner }),
    status, ...(status === "paused" && run?.pauseReason !== undefined ? { pauseReason: run.pauseReason } : {}),
    ...(run?.latest === undefined ? {} : { currentAction: run.latest.summary }),
    ...(run?.latestFinding === undefined ? {} : { latestFinding: { claim: run.latestFinding.claim, standing: run.latestFinding.standing, sources: run.latestFinding.sources } }),
    ...(run?.best === undefined || run.evaluator === undefined ? {} : { best: { metric: run.evaluator.metric, direction: run.evaluator.direction,
      ...(run.evaluator.units === undefined ? {} : { units: run.evaluator.units }), value: run.best.value,
      ...(run.baseline === undefined ? {} : { baseline: run.baseline.value }), attempt: run.best.attempt,
      ...(run.best.revision === undefined ? {} : { revision: run.best.revision }) } }),
    attempts: { used: run?.attempts ?? 0, limit: run?.maxAttempts ?? task.research.maxAttempts },
    minutes: { used: run === undefined ? 0 : Math.floor(researchElapsedMs(run, until) / 60_000), limit: run?.maxMinutes ?? task.research.maxMinutes },
    findings: run?.findings ?? 0,
    questions: { open: count("open"), supported: count("supported"), contradicted: count("contradicted"), unresolved: count("unresolved") },
    steps: run?.version ?? 0, runVersion: run?.version ?? 0,
    controls: {
      pause: live && run !== undefined && run.status === "running",
      resume: live && run?.status === "paused",
      finish: live && run !== undefined && !run.finishRequested,
      stop: live,
    },
  };
}

/**
 * The cards of a project's research Tasks, newest first: each Task's run from its latest event, its
 * owner's name and the time its Task stopped running, so time stops there.
 */
export function researchRunCards(items: readonly ProjectJiraItem[], runs: ReadonlyMap<string, ResearchRunState>, input: {
  readonly now: string;
  readonly ownerLabel: (agentId: string) => string | undefined;
  /** When each Task entered its current lifecycle state. */
  readonly stateSince: ReadonlyMap<string, string>;
  readonly limit?: number;
}) {
  return items.flatMap((item) => {
    const research = item.executionContract?.research;
    if (item.level !== "task" || research === undefined) return [];
    const owner = item.assignedTo?.kind === "agent" ? item.assignedTo.id : undefined;
    const label = owner === undefined ? undefined : input.ownerLabel(owner);
    const since = input.stateSince.get(item.id);
    const source = item.executionContract?.humanDirection?.sourceMessageId;
    return [researchRunCard({ id: item.id, version: item.version, title: item.title, state: item.state, research,
      ...(source === undefined ? {} : { sourceMessageId: source }),
      ...(owner === undefined ? {} : { owner: { id: owner, label: clip(label ?? owner, 160) } }) }, runs.get(item.id), input.now,
      since)];
  }).reverse().slice(0, input.limit ?? 20);
}

/** One journal page for the app: who recorded each entry, never their identities. */
export function researchJournalPageView(taskId: string, page: ResearchJournalPage) {
  const state = page.state;
  return {
    workItemId: taskId, runVersion: state.version, total: state.version,
    ...(state.brief === undefined ? {} : { brief: { version: state.briefVersion, question: state.brief.question, successCriteria: [...state.brief.successCriteria] } }),
    ...(state.evaluator === undefined ? {} : { evaluator: { series: state.series, metric: state.evaluator.metric, direction: state.evaluator.direction,
      ...(state.evaluator.units === undefined ? {} : { units: state.evaluator.units }), evaluatorVersion: state.evaluator.evaluatorVersion,
      attemptMinutes: state.evaluator.attemptMinutes, repeats: state.evaluator.repeats, tolerance: state.evaluator.tolerance } }),
    questions: state.questions.map((question) => ({ ...question })),
    entries: page.entries.map(({ by, ...entry }) => ({ ...JSON.parse(JSON.stringify(entry)) as Record<string, unknown>, by: by.kind })),
    ...(page.nextAfter === undefined ? {} : { nextAfter: page.nextAfter }),
  };
}

/** The summary of a run for its Task's packet; a run not yet started shows its specification. */
export function researchTaskContext(specification: ResearchSpecification, run: ResearchRunState | undefined, now: string): ResearchTaskContext {
  if (run === undefined) {
    return { method: specification.method, objective: specification.objective, status: "running", finishRequested: false,
      minutes: { used: 0, limit: specification.maxMinutes }, attempts: { used: 0, limit: specification.maxAttempts }, cursor: 0, openAttempts: [], questions: [],
      counts: { findings: 0, sources: { read: 0, snippet: 0, failed: 0 }, results: { valid: 0, ineligible: 0, improved: 0 } } };
  }
  return {
    method: run.method, objective: run.objective, status: run.status, ...(run.pauseReason === undefined ? {} : { pauseReason: run.pauseReason }),
    finishRequested: run.finishRequested, minutes: { used: Math.floor(researchElapsedMs(run, now) / 60_000), limit: run.maxMinutes },
    attempts: { used: run.attempts, limit: run.maxAttempts }, cursor: run.version,
    ...(run.brief === undefined ? {} : { brief: { ...run.brief, version: run.briefVersion } }),
    ...(run.evaluator === undefined ? {} : { evaluator: { ...run.evaluator, series: run.series } }),
    ...(run.baseline === undefined ? {} : { baseline: run.baseline }), ...(run.best === undefined ? {} : { best: run.best }),
    openAttempts: run.open, questions: run.questions, ...(run.latest === undefined ? {} : { latest: run.latest.summary }),
    counts: { findings: run.findings, sources: run.sources, results: run.results },
  };
}

/** Shortens text to a limit, ending with an ellipsis. */
function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}
