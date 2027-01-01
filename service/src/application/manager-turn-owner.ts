/** Serialize each Manager conversation independently so project work cannot delay human conversation. In-memory deduplication supplements durable attention; retry-layer ownership prevents uncertain effects from becoming fresh turns. */
import type { ManagerAttentionService, ManagerAttentionSourceKind, ManagerTurnFailure } from "./manager-attention-service.js";
import { MANAGER_DECISION_FEEDBACK_REASON_CODES, requiresProviderSignIn, type ExecutionFailure } from "../ports/index.js";
import { wakeUpSessionKind } from "../domain/index.js";

/**
 * Older versions recorded login errors as uncertain effects requiring reconciliation.
 * They preserve the earlier turn, but cannot be resumed by signing in and say nothing
 * about the current session. Live readiness reports a current credential refusal.
 */
export function isManagerSignInHold(failure: ManagerTurnFailure): boolean {
  return requiresProviderSignIn(failure.reasonCode) && failure.executionFailure?.recovery !== "reconcile";
}

/** A terminal cancellation may be continued by human direction after inspecting saved effects; transport loss remains separately reconciled. */
export function isCancelledManagerTurn(failure: ExecutionFailure | undefined): boolean {
  return failure?.stage === "execution" && failure.effect === "uncertain" && failure.recovery === "none" &&
    /^(?:PERSISTENT_BACKEND_)?(?:CANCELLED|USER_CANCELLED|ABORTED|AGENT_EXECUTION_PAUSED)$/u.test(failure.cause);
}

/**
 * ADR-373: causes that stop an Agent turn without saying anything about its decision: the provider's rate limit, a model
 * that stopped responding or kept polling unchanged state, and a lost connection to its runtime.
 */
const TRANSIENT_MANAGER_TURN_CAUSES = new Set([
  "PROVIDER_RATE_LIMITED", "MODEL_IDLE_TIMEOUT", "COMPACTION_TIMEOUT", "REPETITIVE_TOOL_LOOP", "TRANSPORT_FAILURE", "ACP_RUNTIME_FAILURE",
  "ACP_RUNTIME_PROVIDER_UNAVAILABLE", "ACP_RUNTIME_RECONNECT_UNAVAILABLE", "ACP_RUNTIME_HOST_EXITED", "ACP_RUNTIME_HOST_FAILED",
  "ACP_RUNTIME_PIPE_FAILED", "ACP_RUNTIME_HOST_START_FAILED", "ACP_RUNTIME_HOST_CLOSED",
]);

/** ADR-373: an Agent turn a transient cause stopped; a lower layer that still owns its retry keeps it. */
export function isTransientManagerTurnFailure(failure: ExecutionFailure | undefined): boolean {
  return failure !== undefined && (failure.recovery === "none" || failure.recovery === "reconcile") &&
    TRANSIENT_MANAGER_TURN_CAUSES.has(failure.cause.replace(/^PERSISTENT_BACKEND_/u, ""));
}

/** ADR-373: an invalid Agent decision whose corrections ran out; its wake-up can be decided afresh. */
export function managerTurnCorrectionsExhausted(failure: ExecutionFailure | undefined): boolean {
  return failure !== undefined && failure.stage === "reporting" && failure.effect === "completed" && failure.recovery === "none" &&
    failure.budget?.owner === "reporting" && failure.budget.attemptsUsed >= failure.budget.maximumAttempts &&
    ((MANAGER_DECISION_FEEDBACK_REASON_CODES as readonly string[]).includes(failure.cause) || failure.cause === "PERSISTENT_BACKEND_PERMISSION_DENIED");
}

/** ADR-373: the waits before the Agent's stopped turn continues on its own: 30 seconds, then 2 and 8 minutes. */
export const MANAGER_TURN_CONTINUATION_DELAYS_MS = [30_000, 120_000, 480_000] as const;

/** ADR-373: the wait before automatic continuation `attempt` (1 for the first); later attempts keep the longest wait. */
export function managerTurnContinuationDelayMs(attempt: number): number {
  const delays = MANAGER_TURN_CONTINUATION_DELAYS_MS;
  return delays[Math.min(Math.max(attempt, 1), delays.length) - 1]!;
}

/**
 * ADR-373: the pending failures that a later failure of the same wake-up superseded, given in the order they were recorded.
 * Only a wake-up's latest failure owns its recovery; an earlier one stays pending only when an interruption came between
 * recording its successor and retiring it.
 */
export function supersededManagerTurnFailures<T extends { readonly attentionSourceId: string; readonly sourceMessageId: string; readonly sessionKind?: "human" | "project" }>(
  failures: readonly T[]): readonly T[] {
  const latest = new Map<string, number>(), legacy = new Map<string, number>(), source = new Map<string, number>();
  const sourceKey = (failure: T) => JSON.stringify([failure.sessionKind, failure.sourceMessageId]);
  failures.forEach((failure, index) => {
    source.set(failure.sourceMessageId, index);
    if (failure.sessionKind === undefined) legacy.set(failure.sourceMessageId, index);
    else latest.set(sourceKey(failure), index);
  });
  // Existing records have no session tag. A newer record of their wake-up still retires them after upgrade.
  return failures.filter((failure, index) => failure.sessionKind === undefined
    ? source.get(failure.sourceMessageId)! > index
    : Math.max(latest.get(sourceKey(failure)) ?? -1, legacy.get(failure.sourceMessageId) ?? -1) > index);
}

export interface QueuedManagerTurn {
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly content: string;
  readonly trigger: ManagerAttentionSourceKind;
  /** ADR-377: the human waits on this turn: it continues a turn their message or decision woke. Human messages and their project handoffs always do. */
  readonly answersHuman?: boolean;
  /** An unresolved submitted merge conflict gets the next available project turn after human work. */
  readonly mergeConflict?: true;
  /** Stable conversation identity, independent of where its final response is displayed. */
  readonly sessionKind?: "human" | "project";
}

/**
 * The lane a queued turn runs in: the session it names, else a human message's conversation, else coordination. ADR-393: callers
 * that queue from a durable record name the record's session (wakeUpSessionKind), and the running turn keeps this lane.
 */
export function managerTurnSessionKind(input: Pick<QueuedManagerTurn, "trigger" | "sessionKind">): "human" | "project" {
  return input.sessionKind ?? (input.trigger === "humanMessage" ? "human" : "project");
}

/**
 * ADR-393: whether a message steered into a human-session turn belongs to the turn now running. `chain` holds the turn's wake-up
 * and every failure it continues, back to the first message; `continues` names the wake-up a failure continues. A message steered
 * into an earlier continuation recorded that continuation's failure as its parent, so the parent's own wake-up counts too.
 */
export function steeredInputBelongsToTurn(parentTurnSourceId: string | undefined, chain: ReadonlySet<string>,
  continues: (sourceId: string) => string | undefined): boolean {
  if (parentTurnSourceId === undefined) return false;
  if (chain.has(parentTurnSourceId)) return true;
  const wakeUp = continues(parentTurnSourceId);
  return wakeUp !== undefined && chain.has(wakeUp);
}

/** ADR-377: the human's messages and decisions, and continuations of turns they woke, wait in the lane that runs first. */
export function turnAnswersHuman(input: Pick<QueuedManagerTurn, "trigger" | "answersHuman">): boolean {
  return input.trigger === "humanMessage" || input.trigger === "projectHandoff" || input.answersHuman === true;
}

/** One queued turn, a cancellation being saved for it, and a promise that settles once it ran or was skipped. */
interface QueuedTurnEntry {
  readonly key: string;
  readonly input: QueuedManagerTurn;
  state: "queued" | "executing" | "cancelled";
  cancellation: Promise<unknown> | undefined;
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

/** The running turn's lightweight record: its wake-up and start, never model content. */
export interface ManagerTurnActivity {
  readonly sessionKind: "human" | "project";
  readonly sourceMessageId: string;
  readonly startedAt: string;
  readonly sequence: number;
  /** ADR-379: what woke the turn and whether the human waits on it, for the quick status. */
  readonly trigger: QueuedManagerTurn["trigger"];
  readonly answersHuman: boolean;
  /** Content-free purpose of this exact active turn, selected from its durable wake-up. */
  readonly activity?: NonNullable<import("@orchestra/schemas/wire").ManagerCommunicationProjection["activity"]>;
}

/** Independent conversation queues; project turns retain human-wait priority and FIFO within each priority class. */
interface ProjectTurnLanes {
  readonly human: QueuedTurnEntry[];
  readonly routine: QueuedTurnEntry[];
}

/** Serializes each Manager conversation independently and owns joins between turns and recovery. */
export class ManagerTurnOwner {
  readonly #resumeRequested = new Set<string>();
  readonly #draining = new Set<string>();
  readonly #lanes = new Map<string, ProjectTurnLanes>();
  readonly #entries = new Map<string, QueuedTurnEntry>();
  readonly #recoveries = new Map<string, Promise<number>>();
  readonly #explicitRecoveries = new Set<string>();
  readonly #completedRecoveries = new Set<string>();
  readonly #activities = new Map<string, Partial<Record<"human" | "project", ManagerTurnActivity>>>();
  /** Inject addressed execution, a clock and durable attention reads while keeping queue state local to this owner. */
  constructor(private readonly dependencies: {
    /** Explicit false retains serialization for a legacy executor with only one conversation. */
    readonly supportsConcurrentSessions?: boolean;
    readonly paused?: (projectId: string) => Promise<boolean>;
    readonly cachedPaused?: (projectId: string) => boolean;
    readonly resumesPausedFailure?: (projectId: string, attentionSourceId: string) => Promise<boolean>;
    readonly tenantId: string;
    readonly now: () => string;
    readonly execute: (input: QueuedManagerTurn) => Promise<void>;
    /** Invalidate current activity after its in-memory record changes, including a terminal turn without a reply. */
    readonly activityChanged?: (projectId: string) => void;
    /** ADR-377: `read` tells which stopped wake-ups were the human's; without it recovery turns keep arrival order. */
    readonly attention: Pick<ManagerAttentionService, "pending" | "pendingManagerTurnFailures"> & Partial<Pick<ManagerAttentionService, "read">>;
  }) {}

  #sessionKind(input: Pick<QueuedManagerTurn, "trigger" | "sessionKind">): "human" | "project" {
    return this.dependencies.supportsConcurrentSessions === false ? "project" : managerTurnSessionKind(input);
  }

  /** Deduplicate the pending source/trigger and queue the turn in its lane, allowing later work after a rejected turn. */
  queue(input: QueuedManagerTurn): boolean {
    return this.#enqueue(input) !== undefined;
  }

  /** Queue a new source/trigger and start the project's run of turns when none is running. */
  #enqueue(input: QueuedManagerTurn): QueuedTurnEntry | undefined {
    const sessionKind = this.#sessionKind(input);
    const key = JSON.stringify([input.projectId, sessionKind, input.sourceMessageId, input.trigger]);
    if (this.#entries.has(key)) return undefined;
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const entry: QueuedTurnEntry = { key, input: { ...input, sessionKind }, state: "queued", cancellation: undefined, settled, settle };
    this.#entries.set(key, entry);
    let lanes = this.#lanes.get(input.projectId);
    if (lanes === undefined) {
      const created: ProjectTurnLanes = { human: [], routine: [] };
      lanes = created;
      this.#lanes.set(input.projectId, created);
    }
    (sessionKind === "human" ? lanes.human : lanes.routine).push(entry);
    this.dependencies.activityChanged?.(input.projectId);
    // Another conversation starts independently; the project drain preserves human-wait priority.
    const queuedLanes = lanes;
    void Promise.resolve().then(() => this.#drain(input.projectId, sessionKind, queuedLanes));
    return entry;
  }

  /** Run human turns in order. The project lane serves human waits, then merge conflicts, then remaining work. */
  async #drain(projectId: string, sessionKind: "human" | "project", lanes: ProjectTurnLanes): Promise<void> {
    const sessionKey = JSON.stringify([projectId, sessionKind]);
    if (this.#draining.has(sessionKey)) return;
    this.#draining.add(sessionKey);
    const queue = sessionKind === "human" ? lanes.human : lanes.routine;
    try {
    for (;;) {
      if (await this.dependencies.paused?.(projectId)) break;
      const humanWaiting = sessionKind === "project" ? queue.findIndex(entry => turnAnswersHuman(entry.input)) : -1;
      const conflict = sessionKind === "project" && humanWaiting < 0 ? queue.findIndex(entry => entry.input.mergeConflict) : -1;
      const entry = queue.splice(Math.max(0, humanWaiting, conflict), 1)[0];
      if (entry === undefined) break;
      let held = false;
      try {
        // A later cancel may replace the promise while an earlier save settles.
        // Wait for the current reservation before inspecting executable state.
        let waitedForCancellation = false;
        while (entry.cancellation !== undefined) {
          waitedForCancellation = true;
          await entry.cancellation.catch(() => undefined);
        }
        if (entry.state !== "cancelled") {
          // A failed cancellation restores admission, but may have waited across a human pause.
          if (waitedForCancellation && await this.dependencies.paused?.(projectId)) {
            queue.unshift(entry); held = true; break;
          }
          entry.state = "executing";
          await this.dependencies.execute(entry.input);
        }
      } catch {
        // The execution boundary records failures; the next turn still runs.
      } finally {
        if (!held) { this.#entries.delete(entry.key); entry.settle(); this.dependencies.activityChanged?.(projectId); }
      }
    }
    } finally {
      this.#draining.delete(sessionKey);
      if (lanes.human.length === 0 && lanes.routine.length === 0 && this.#lanes.get(projectId) === lanes &&
          !["human", "project"].some(kind => this.#draining.has(JSON.stringify([projectId, kind])))) this.#lanes.delete(projectId);
      if (this.#resumeRequested.delete(sessionKey)) this.resume(projectId);
    }
  }

  /** Resume held lanes without manufacturing another wake-up. */
  resume(projectId: string): void {
    const lanes = this.#lanes.get(projectId);
    if (lanes === undefined) return;
    for (const sessionKind of ["human", "project"] as const) {
      const key = JSON.stringify([projectId, sessionKind]);
      if (this.#draining.has(key)) this.#resumeRequested.add(key);
      else void this.#drain(projectId, sessionKind, lanes);
    }
  }
  /** Preparing and executing turns stay active until their boundary settles. */
  executing(projectId: string, sessionKind?: "human" | "project"): boolean {
    return [...this.#entries.values()].some(entry => entry.input.projectId === projectId && entry.state === "executing" &&
      (sessionKind === undefined || this.#sessionKind(entry.input) === sessionKind));
  }

  /** Current queue custody of one durable wake-up, including preparation before visible activity starts. */
  handling(projectId: string, sourceMessageId: string): boolean {
    return [...this.#entries.values()].some(entry => entry.input.projectId === projectId &&
      entry.input.sourceMessageId === sourceMessageId && entry.state !== "cancelled");
  }

  /** Reserve cancellation before awaiting persistence so a ready queued turn cannot start in the gap. */
  cancelQueued<T>(projectId: string, sourceMessageId: string, commit: () => Promise<T>): Promise<T> {
    // The initial One shot brief and an ordinary follow-up occupy different lanes.
    const find = (lane: "human" | "project") =>
      this.#entries.get(JSON.stringify([projectId, lane, sourceMessageId, "humanMessage"]));
    const entry = find("human") ?? find("project");
    if (entry?.state === "executing") return Promise.reject(new Error("AGENT_INPUT_ALREADY_RUNNING"));
    if (entry === undefined) return commit(); // Paused/restarted queue: durable attention is the fence.
    const precedingCancellation = entry.cancellation;
    entry.state = "cancelled";
    const cancellation = (precedingCancellation ?? Promise.resolve()).catch(() => undefined).then(commit)
      .then((result) => {
        if (entry.cancellation === cancellation) entry.cancellation = undefined;
        return result;
      }, (error: unknown) => {
        if (entry.cancellation === cancellation) {
          entry.state = "queued";
          entry.cancellation = undefined;
        }
        throw error;
      });
    entry.cancellation = cancellation;
    return cancellation;
  }

  /** Record visible activity when execution starts, independently of queued but not-yet-running turns. */
  started(input: QueuedManagerTurn, activity?: ManagerTurnActivity["activity"]): void {
    const sessionKind = this.#sessionKind(input);
    this.#activities.set(input.projectId, { ...this.#activities.get(input.projectId), [sessionKind]: {
      sourceMessageId: input.sourceMessageId, startedAt: this.dependencies.now(), sequence: 1,
      sessionKind, trigger: input.trigger, answersHuman: turnAnswersHuman(input),
      ...(activity === undefined ? {} : { activity }) } });
    this.dependencies.activityChanged?.(input.projectId);
  }
  /** ADR-379: the human's message was steered into the running turn of this wake-up, which now answers them too. */
  humanJoined(projectId: string, sourceMessageId: string): void {
    const activities = this.#activities.get(projectId);
    for (const sessionKind of ["human", "project"] as const) {
      const activity = activities?.[sessionKind];
      if (activity?.sourceMessageId === sourceMessageId && !activity.answersHuman) activities![sessionKind] = { ...activity, answersHuman: true };
    }
  }
  /** Clear activity only if it still belongs to the finishing source message. */
  finished(input: QueuedManagerTurn): void {
    const sessionKind = this.#sessionKind(input), activities = this.#activities.get(input.projectId);
    if (activities?.[sessionKind]?.sourceMessageId !== input.sourceMessageId) return;
    delete activities[sessionKind];
    if (Object.keys(activities).length === 0) this.#activities.delete(input.projectId);
    this.dependencies.activityChanged?.(input.projectId);
  }
  /** Return the current turn’s lightweight activity record without inspecting model content. */
  activity(projectId: string, sessionKind?: "human" | "project"): ManagerTurnActivity | undefined {
    const activities = this.#activities.get(projectId);
    return sessionKind === undefined ? activities?.human ?? activities?.project : activities?.[sessionKind];
  }
  /** Both lightweight activities, human first, without reading either runtime's content. */
  activities(projectId: string): readonly ManagerTurnActivity[] {
    const activities = this.#activities.get(projectId);
    return [activities?.human, activities?.project].filter((activity): activity is ManagerTurnActivity => activity !== undefined);
  }
  /**
   * ADR-379/393: how many turns wait, counts only, for the quick status: messages for the human session, the human's requests and
   * decisions for coordination (they run before its other wake-ups), and coordination's other wake-ups.
   */
  queued(projectId: string): { readonly human: number; readonly forYou: number; readonly routine: number } {
    const lanes = this.#lanes.get(projectId);
    const waiting = (entries: readonly QueuedTurnEntry[] | undefined, forHuman?: boolean) => entries?.filter(({ state, input }) =>
      state === "queued" && (forHuman === undefined || turnAnswersHuman(input) === forHuman)).length ?? 0;
    return { human: waiting(lanes?.human), forYou: waiting(lanes?.routine, true), routine: waiting(lanes?.routine, false) };
  }
  /** Treat queued turns, reported activity and active recovery as project conversation work. */
  busy(projectId: string): boolean { return this.#lanes.has(projectId) || this.#activities.has(projectId) || this.#recoveries.has(projectId); }
  /** Expose current turn/recovery promises for callers that need to join lifecycle work; a turn's promise settles when it ends. */
  pending(): readonly Promise<unknown>[] { return [...[...this.#entries.values()].filter(entry => entry.state === "executing" || !this.dependencies.cachedPaused?.(entry.input.projectId)).map(({ settled }) => settled), ...[...this.#recoveries].filter(([projectId]) => !this.dependencies.cachedPaused?.(projectId) || this.executing(projectId)).map(([, run]) => run)]; }

  /** Coalesce recovery per project and retain an explicit retry request even when it joins an existing recovery. */
  recover(projectId: string, explicit = false, signedInFailures?: ReadonlySet<string>): Promise<number> {
    if (this.dependencies.cachedPaused?.(projectId)) return Promise.resolve(0);
    if (explicit) this.#explicitRecoveries.add(projectId);
    const existing = this.#recoveries.get(projectId);
    // A generic readiness pass may already have skipped these holds. Re-read the
    // exact saved failures after it settles, never broaden that pass to a human Retry.
    if (existing !== undefined) return signedInFailures === undefined ? existing
      : existing.then(() => this.recover(projectId, false, signedInFailures));
    const sessionKinds = this.dependencies.supportsConcurrentSessions === false ? ["project"] as const : ["human", "project"] as const;
    const run = Promise.all(sessionKinds.map(kind => this.#recover(projectId, kind, signedInFailures)))
      .then(counts => counts.reduce((total, count) => total + count, 0));
    const tracked = run.finally(() => {
      if (this.#recoveries.get(projectId) === tracked) {
        this.#recoveries.delete(projectId);
        this.#explicitRecoveries.delete(projectId);
      }
    });
    this.#recoveries.set(projectId, tracked);
    return tracked;
  }

  /** Wait for the queued turns to settle, filter durable failures by effect and budget ownership, then join permitted retries and remember settled sources. */
  async #recover(projectId: string, sessionKind: "human" | "project", signedInFailures?: ReadonlySet<string>): Promise<number> {
    // A readiness transition and an explicit retry must observe the same settled
    // failure, never the transient source plus its replacement attention.
    await Promise.all([...this.#entries.values()].filter(({ input }) => input.projectId === projectId && this.#sessionKind(input) === sessionKind).map(({ settled }) => settled));
    const scope = { tenantId: this.dependencies.tenantId, projectId };
    const pending = [...await this.dependencies.attention.pending(scope)];
    const origins = new Map<string, Awaited<ReturnType<ManagerAttentionService["read"]>>>();
    // A preserved failure may predate conversation identities. Its durable source takes precedence over response routing.
    await Promise.all([...new Set(pending.flatMap(item => item.managerTurnFailure?.sessionKind === undefined && item.managerTurnFailure?.sourceMessageId !== undefined
      ? [item.managerTurnFailure.sourceMessageId] : []))].map(async sourceId => {
      origins.set(sourceId, await this.dependencies.attention.read?.({ ...scope, sourceId }).catch(() => undefined));
    }));
    const failureSessionKind = (failure: NonNullable<(typeof pending)[number]["managerTurnFailure"]>): "human" | "project" => {
      if (this.dependencies.supportsConcurrentSessions === false) return "project";
      if (failure.sessionKind !== undefined) return failure.sessionKind;
      // ADR-393: an older failure takes its wake-up's recorded session.
      const source = origins.get(failure.sourceMessageId);
      return source !== undefined ? wakeUpSessionKind(source) : failure.answersHuman === true ? "human" : "project";
    };
    const matching = pending.filter(item => item.managerTurnFailure !== undefined && failureSessionKind(item.managerTurnFailure) === sessionKind);
    const retried = new Set<string>();
    const candidates: string[] = [];
    const sourceFailures = new Map<string, { failure: ExecutionFailure | undefined; resumed: boolean; signedIn: boolean }[]>();
    for (const attention of matching) {
      if (attention.sourceKind !== "managerTurnFailure") continue;
      const source = attention.managerTurnFailure?.sourceMessageId;
      if (source === undefined) continue;
      const failures = sourceFailures.get(source) ?? [];
      failures.push({ failure: attention.managerTurnFailure?.executionFailure,
        signedIn: signedInFailures?.has(attention.sourceId) === true && attention.managerTurnFailure !== undefined &&
          isManagerSignInHold(attention.managerTurnFailure),
        resumed: await this.dependencies.resumesPausedFailure?.(projectId, attention.sourceId) ?? false });
      sourceFailures.set(source, failures);
    }
    for (const [sourceMessageId, failures] of sourceFailures) {
      // A continuation can add a different failure for the same source. An old
      // cancellation must not override any still-pending recovery fence.
      const blocked = failures.some(({ failure, resumed, signedIn }) => {
        // Continue only the exact authentication stops seen at sign-in. Other
        // failures on the same source still require their own recovery decision.
        if (signedInFailures !== undefined && !this.#explicitRecoveries.has(projectId)) {
          if (!signedIn) return true;
          if (failure === undefined) return false;
          if (!requiresProviderSignIn(failure.cause) || failure.recovery !== "none" || failure.budget) return true;
          return failure.effect !== "notStarted" && !(failure.stage === "execution" && failure.effect === "uncertain");
        }
        const explicit = this.#explicitRecoveries.has(projectId) || resumed &&
          (isCancelledManagerTurn(failure) || failure?.cause === "AGENT_EXECUTION_PAUSED");
        if (failure === undefined) return false;
        if (requiresProviderSignIn(failure.cause) && failure.recovery === "none" && failure.stage === "execution" &&
            failure.effect === "uncertain" && !failure.budget) return !explicit;
        // ADR-373: your Retry also continues a turn a transient cause stopped, from current state and receipts, and
        // decides afresh a wake-up whose corrections ran out. Readiness cannot grant either.
        if (explicit &&
            (isTransientManagerTurnFailure(failure) || managerTurnCorrectionsExhausted(failure))) return false;
        // ADR-324: an explicit retry continues a terminally cancelled Agent turn
        // from current state and receipts. Readiness cannot grant that authority.
        const cancelledContinuation = explicit && isCancelledManagerTurn(failure);
        if ((!cancelledContinuation && failure.effect === "uncertain") || failure.recovery === "reconcile") return true;
        // ACP owns transport retries and the reporting adapter owns report
        // continuation. This queue cannot turn either into a fresh model turn.
        if (failure.recovery === "retryTransport" || failure.recovery === "continueReporting") return true;
        if (failure.recovery === "retryTask" && failure.budget?.owner !== "task") return true;
        if (failure.recovery === "none" &&
            !cancelledContinuation && (!explicit || failure.effect !== "notStarted")) return true;
        return failure.budget !== undefined && failure.budget.attemptsUsed >= failure.budget.maximumAttempts;
      });
      if (blocked || this.#completedRecoveries.has(JSON.stringify([projectId, sessionKind, sourceMessageId]))) continue;
      candidates.push(sourceMessageId);
    }
    // ADR-377/378: a recovery turn for a wake-up the human waits on keeps their place. A failure says so; an older one only by
    // its source, so read every source first and queue the recovery turns together.
    const flagged = new Set(matching.flatMap(({ managerTurnFailure }) => managerTurnFailure?.answersHuman === true ? [managerTurnFailure.sourceMessageId] : []));
    const answersHuman = await Promise.all(candidates.map(sourceId => flagged.has(sourceId) ? true
      : this.dependencies.attention.read?.({ ...scope, sourceId }).then(source => source?.sourceKind === "humanMessage", () => false)));
    const settled: Promise<void>[] = [];
    candidates.forEach((sourceMessageId, index) => {
      const entry = this.#enqueue({ projectId, sourceMessageId, content: "", trigger: "reconciliation", sessionKind,
        ...(answersHuman[index] === true ? { answersHuman: true } : {}) });
      if (entry === undefined) return;
      retried.add(sourceMessageId);
      settled.push(entry.settled);
    });
    await Promise.all(settled);
    if (retried.size > 0) {
      const remaining = new Set((await this.dependencies.attention.pendingManagerTurnFailures(scope)).map(failure => failure.sourceMessageId));
      for (const source of retried) if (!remaining.has(source)) this.#completedRecoveries.add(JSON.stringify([projectId, sessionKind, source]));
    }
    return retried.size;
  }
}
