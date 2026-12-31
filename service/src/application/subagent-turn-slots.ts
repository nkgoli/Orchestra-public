/**
 * ADR-276: at most six subagent Task turns run at once in a project. A turn waits for a
 * slot before any durable execution checkpoint, so a queued Task keeps its not-started
 * state and a restart finds it again. Resumed work (recovery, Agent replies) goes ahead
 * of new starts; human-directed turns never wait but still count. Waiting changes no
 * owner, scope or declared dependency. Starts favor priority, then the longest remaining chain, then direct dependents.
 *
 * ADR-293: a turn may name exclusive keys. A model server on this machine or the local
 * network is shared across projects, so its profiles run one turn at a time; a waiting turn blocked only by
 * its key does not hold up other queued turns. (ADR-356 retired the Conserve tokens
 * writer key: writers of one shared checkout run in parallel.)
 */
import { MAX_PARALLEL_SUBAGENTS } from "../domain/index.js";
import { compareStarts, type StartRank } from "./task-scheduling.js";

// ADR-327: the human sets the per-project limit in Settings; a change admits or holds back queued turns from the next release or start.

/** `resume` and `start` wait for a slot, resumed work first; `immediate` never waits. */
export type SubagentTurnLane = "resume" | "start" | "immediate";

/** A turn either ran, or was still queued when the service began shutting down. */
export type SubagentTurnOutcome<T> =
  | { readonly status: "ran"; readonly value: T }
  | { readonly status: "closed" };

/** One project's slot use; `queued` lists Task IDs in admission order. */
export interface SubagentTurnObservation {
  readonly limit: number;
  readonly running: number;
  readonly queued: readonly string[];
}

export type SubagentTurnProgress = {
  readonly kind: "projectSlot" | "localModel" | "resource" | "admitted";
  readonly since: string;
};

const isLocalModel = (key: string) => key.startsWith("local-model:");

const heavy = (key: string) => key.startsWith("host-work:");
const sharedKey = (key: string) => isLocalModel(key) || heavy(key);

interface Waiter {
  readonly rank: StartRank;
  readonly order: number;
  readonly workItemId: string;
  readonly since: string;
  readonly lane: "resume" | "start";
  readonly exclusiveKeys: readonly string[];
  readonly admit: (slot: symbol | undefined) => void;
}

function compareWaiting(a: Waiter, b: Waiter): number {
  return Number(a.lane === "start") - Number(b.lane === "start") ||
    (a.lane === "start" ? compareStarts(a.rank, b.rank) : 0) || a.order - b.order;
}

interface RunningTurn {
  readonly workItemId: string;
  readonly since: string;
  readonly exclusiveKeys: readonly string[];
  /** The owner has separate attempt controls. Only a borrowed slot owns a helper signal. */
  readonly helper?: AbortController;
  readonly helperProfile?: string;
}

interface ProjectSlots {
  readonly running: Map<symbol, RunningTurn>;
  waiting: Waiter[];
}

/** Per-project admission for subagent Task turns; one instance per sidecar. */
export class SubagentTurnSlots {
  readonly #projects = new Map<string, ProjectSlots>();
  readonly #sharedUsers = new Map<string, number>();
  #arrival = 0;
  #closed = false;

  /** `changed` is told whenever a project's running or queued turns change; `limit` is read live, so a lowered limit lets running turns finish. */
  constructor(private readonly options: {
    readonly now?: () => string;
    readonly limit?: number | (() => number);
    /** ADR-327: how many turns may hold one exclusive key at once (one by default), such as a local model server's. */
    readonly keyCapacity?: (key: string) => number;
    /** Sustained host pressure serializes new heavy starts without cancelling active work. */
    readonly hostPressure?: () => boolean;
    readonly changed?: (projectId: string) => void;
  } = {}) {}

  /** Whether any project still holds or awaits a turn, including borrowed slots. */
  get busy(): boolean {
    return this.#projects.size > 0;
  }

  /** The limit in force now. */
  get #limit(): number {
    const limit = typeof this.options.limit === "function" ? this.options.limit() : this.options.limit;
    return limit !== undefined && Number.isSafeInteger(limit) && limit >= 1 ? limit : MAX_PARALLEL_SUBAGENTS;
  }

  /** Run one Task turn under the project's limit and release its slot however the turn ends. */
  async run<T>(projectId: string, workItemId: string, lane: SubagentTurnLane,
    turn: () => Promise<T>, exclusiveKey?: string | readonly (string | undefined)[],
    rank: StartRank = {}): Promise<SubagentTurnOutcome<T>> {
    const keys = [...new Set((Array.isArray(exclusiveKey) ? exclusiveKey : [exclusiveKey])
      .filter((key): key is string => typeof key === "string"))];
    const slot = await this.#acquire(projectId, workItemId, lane, keys, rank);
    if (slot === undefined) return { status: "closed" };
    try {
      return { status: "ran", value: await turn() };
    } finally {
      this.#release(projectId, slot);
    }
  }

  /** Helpers borrow spare capacity only. A parent holding the last slot must never queue behind itself. */
  tryHelper<T>(projectId: string, workItemId: string, key: string | readonly string[] | undefined,
    work: (shutdown: AbortSignal) => Promise<T>, helperProfile?: string): Promise<T> | undefined {
    if (this.#closed) return undefined;
    const slots = this.#slots(projectId);
    const keys = key === undefined ? [] : typeof key === "string" ? [key] : [...new Set(key)];
    // A queued owner waiting on a different resource cannot use this spare slot.
    if (slots.running.size >= this.#limit || this.#held(slots, keys) ||
        slots.waiting.some(waiter => !this.#held(slots, waiter.exclusiveKeys) ||
          waiter.exclusiveKeys.some(resource => keys.includes(resource)))) {
      this.#forgetIdle(projectId, slots);
      return undefined;
    }
    const helper = new AbortController();
    const slot = this.#occupy(slots, workItemId, keys, helper, helperProfile);
    this.options.changed?.(projectId);
    return Promise.resolve().then(() => {
      helper.signal.throwIfAborted();
      return work(helper.signal);
    }).finally(() => this.#release(projectId, slot));
  }

  /** Report the project's running count and queued Tasks without changing them. */
  observe(projectId: string): SubagentTurnObservation {
    const slots = this.#projects.get(projectId);
    return {
      limit: this.#limit,
      running: slots?.running.size ?? 0,
      queued: slots?.waiting.map(({ workItemId }) => workItemId) ?? [],
    };
  }

  progress(projectId: string): ReadonlyMap<string, SubagentTurnProgress> {
    const slots = this.#projects.get(projectId);
    const progress = new Map<string, SubagentTurnProgress>();
    if (slots === undefined) return progress;
    const projectFull = slots.running.size >= this.#limit;
    for (const { workItemId, exclusiveKeys, since } of slots.waiting) {
      const localBusy = !projectFull && exclusiveKeys.some(key => isLocalModel(key) && this.#held(slots, [key]));
      progress.set(workItemId, { kind: projectFull ? "projectSlot" : localBusy ? "localModel" : "resource", since });
    }
    // Additional readers for the same Task must not reset its observed start time.
    for (const { workItemId, since } of slots.running.values()) {
      if (progress.get(workItemId)?.kind !== "admitted") progress.set(workItemId, { kind: "admitted", since });
    }
    return progress;
  }

  /**
   * ADR-398: whether every slot stays taken once the named Tasks' turns end, counting the queued turns that would take the
   * freed slots. A queued turn held back only by another turn's exclusive key takes none, so its slot stays free.
   */
  fullWithout(projectId: string, endedWorkItemIds: ReadonlySet<string>): boolean {
    const slots = this.#projects.get(projectId);
    if (slots === undefined) return false;
    const taken: { readonly exclusiveKeys: readonly string[] }[] = [...slots.running.values()]
      .filter(({ workItemId }) => !endedWorkItemIds.has(workItemId));
    for (const waiter of slots.waiting) {
      if (this.#closed || taken.length >= this.#limit) break;
      if (!endedWorkItemIds.has(waiter.workItemId) && !this.#held(slots, waiter.exclusiveKeys, taken)) taken.push(waiter);
    }
    return taken.length >= this.#limit;
  }

  /** Reprice only queued starts after progress. Never admit extra work, change
   * authored priority, or move recovery and human turns behind a new start. */
  refreshStartRanks(projectId: string, ranks: ReadonlyMap<string, StartRank>): void {
    const slots = this.#projects.get(projectId);
    if (!slots?.waiting.length) return;
    const previous = slots.waiting;
    slots.waiting = previous.map(waiter => {
      if (waiter.lane !== "start") return waiter;
      return { ...waiter, rank: { ...ranks.get(waiter.workItemId), ...(waiter.rank.priority ? { priority: waiter.rank.priority } : {}) } };
    }).sort(compareWaiting);
    if (slots.waiting.some((waiter, i) => waiter.order !== previous[i]?.order)) this.options.changed?.(projectId);
  }

  /** Admit queued turns a raised limit now has room for; the service calls it after the human changes the limit. */
  admitQueued(): void {
    this.#admitAcrossProjects();
  }

  /** Host resources and local model servers can free capacity for a different project.
   * Use one admission order without exporting other projects' Task identities. */
  #admitAcrossProjects(releasedProject?: string): void {
    const changed = new Set<string>();
    if (releasedProject !== undefined) changed.add(releasedProject);
    const pending = [...this.#projects].flatMap(([projectId, slots]) =>
      slots.waiting.map(waiter => ({ projectId, slots, waiter })));
    pending.sort(({ waiter: a }, { waiter: b }) => compareWaiting(a, b));
    const admitted = new Set<Waiter>();
    for (const { projectId, slots, waiter } of pending) {
      if (this.#closed || slots.running.size >= this.#limit || this.#held(slots, waiter.exclusiveKeys)) continue;
      admitted.add(waiter);
      changed.add(projectId);
      waiter.admit(this.#occupy(slots, waiter.workItemId, waiter.exclusiveKeys));
    }
    for (const projectId of changed) {
      const slots = this.#projects.get(projectId);
      if (slots) slots.waiting = slots.waiting.filter(waiter => !admitted.has(waiter));
    }
    for (const projectId of changed) this.options.changed?.(projectId);
  }

  /** Stop only the named Tasks' helpers and remove their waiting turns. Retained owner sessions can stay open. */
  pause(projectId: string, workItemIds: ReadonlySet<string>, profileId?: string): void {
    const slots = this.#projects.get(projectId);
    if (slots === undefined) return;
    for (const turn of slots.running.values()) {
      if (workItemIds.has(turn.workItemId) || (profileId !== undefined && profileId === turn.helperProfile)) turn.helper?.abort();
    }
    for (let index = slots.waiting.length - 1; index >= 0; index--) {
      const waiter = slots.waiting[index]!;
      if (!workItemIds.has(waiter.workItemId)) continue;
      slots.waiting.splice(index, 1); waiter.admit(undefined);
    }
    this.#forgetIdle(projectId, slots);
    this.options.changed?.(projectId);
  }

  /** Stop admitting waiting lanes. Queued turns resolve `closed` without running; running and human-directed turns proceed. */
  close(): void {
    this.#closed = true;
    for (const [projectId, slots] of [...this.#projects]) {
      for (const turn of slots.running.values()) turn.helper?.abort();
      const waiting = slots.waiting.splice(0);
      for (const waiter of waiting) waiter.admit(undefined);
      this.#forgetIdle(projectId, slots);
      if (waiting.length > 0) this.options.changed?.(projectId);
    }
  }

  /** Occupy a free slot now, or queue by lane, priority, dependent count and arrival. */
  #acquire(projectId: string, workItemId: string, lane: SubagentTurnLane, exclusiveKeys: readonly string[], rank: StartRank): Promise<symbol | undefined> {
    // A human-directed turn keeps its pre-limit behavior, including during shutdown.
    if (this.#closed && lane !== "immediate") return Promise.resolve(undefined);
    const slots = this.#slots(projectId);
    if (lane === "immediate" || (slots.waiting.length === 0 && slots.running.size < this.#limit && !this.#held(slots, exclusiveKeys))) {
      const slot = this.#occupy(slots, workItemId, exclusiveKeys);
      this.options.changed?.(projectId);
      return Promise.resolve(slot);
    }
    return new Promise((admit) => {
      const waiter: Waiter = { order: ++this.#arrival, workItemId, lane, exclusiveKeys, rank, admit, since: this.options.now?.() ?? new Date().toISOString() };
      const position = slots.waiting.findIndex(entry => compareWaiting(waiter, entry) < 0);
      if (position === -1) slots.waiting.push(waiter);
      else slots.waiting.splice(position, 0, waiter);
      this.#admitWaiting(slots);
      this.options.changed?.(projectId);
    });
  }

  /** Free a slot and hand free capacity to queued turns in order. */
  #release(projectId: string, slot: symbol): void {
    const slots = this.#projects.get(projectId);
    const turn = slots?.running.get(slot);
    if (!slots || !turn) return;
    slots.running.delete(slot);
    if (turn.exclusiveKeys.some(sharedKey)) {
      for (const key of turn.exclusiveKeys.filter(sharedKey)) {
        const count = this.#sharedUsers.get(key)! - 1;
        if (count) this.#sharedUsers.set(key, count);
        else this.#sharedUsers.delete(key);
      }
      this.#forgetIdle(projectId, slots);
      this.#admitAcrossProjects(projectId);
      return;
    }
    this.#admitWaiting(slots);
    this.#forgetIdle(projectId, slots);
    this.options.changed?.(projectId);
  }

  /** Admit queued turns in order while capacity remains, skipping any whose exclusive key is in use. */
  #admitWaiting(slots: ProjectSlots): void {
    // Occupy before resolving so a turn arriving meanwhile cannot take the freed slot.
    for (let index = 0; !this.#closed && index < slots.waiting.length && slots.running.size < this.#limit;) {
      const next = slots.waiting[index]!;
      if (this.#held(slots, next.exclusiveKeys)) { index += 1; continue; }
      slots.waiting.splice(index, 1);
      next.admit(this.#occupy(slots, next.workItemId, next.exclusiveKeys));
    }
  }

  /** Only local servers and heavy host work have shared capacity. For a hypothetical release, replace
   * this project's holders with its projected turns, leaving other projects intact. */
  #held(slots: ProjectSlots, exclusiveKeys: readonly string[],
    projected?: readonly { readonly exclusiveKeys: readonly string[] }[]): boolean {
    // One combined host slot under sustained pressure. Keep a path forward for
    // the first heavy turn and leave unrelated and remote work unaffected.
    if (exclusiveKeys.some(heavy) && this.options.hostPressure?.()) {
      for (const other of this.#projects.values()) {
        const turns = other === slots && projected ? projected : other.running.values();
        for (const turn of turns) if (turn.exclusiveKeys.some(heavy)) return true;
      }
    }
    return exclusiveKeys.some(key => {
      const shared = sharedKey(key);
      const holds = (turn: { readonly exclusiveKeys: readonly string[] }) => turn.exclusiveKeys.includes(key);
      let holders = shared ? this.#sharedUsers.get(key) ?? 0 : [...slots.running.values()].filter(holds).length;
      if (projected) {
        const others = shared ? holders - [...slots.running.values()].filter(holds).length : 0;
        holders = others + projected.filter(holds).length;
      }
      const capacity = this.options.keyCapacity?.(key) ?? 1;
      return holders >= (Number.isSafeInteger(capacity) && capacity >= 1 ? capacity : 1);
    });
  }

  /** Record one running turn for the Task. */
  #occupy(slots: ProjectSlots, workItemId: string, exclusiveKeys: readonly string[] = [], helper?: AbortController,
    helperProfile?: string): symbol {
    const slot = Symbol(workItemId);
    for (const key of exclusiveKeys.filter(sharedKey)) {
      this.#sharedUsers.set(key, (this.#sharedUsers.get(key) ?? 0) + 1);
    }
    slots.running.set(slot, { workItemId, exclusiveKeys, since: this.options.now?.() ?? new Date().toISOString(),
      ...(helper ? { helper } : {}), ...(helperProfile ? { helperProfile } : {}) });
    return slot;
  }

  /** Return the project's slot state, creating it on first use. */
  #slots(projectId: string): ProjectSlots {
    let slots = this.#projects.get(projectId);
    if (slots === undefined) {
      slots = { running: new Map(), waiting: [] };
      this.#projects.set(projectId, slots);
    }
    return slots;
  }

  /** Drop an idle project's entry so the map tracks only projects with turns. */
  #forgetIdle(projectId: string, slots: ProjectSlots): void {
    if (slots.running.size === 0 && slots.waiting.length === 0) this.#projects.delete(projectId);
  }
}
