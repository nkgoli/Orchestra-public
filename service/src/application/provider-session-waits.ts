/** Share a provider's explicit session deadline across exact Task owners without
 * taking a slot or spending a retry. Failed attempt records own durability.
 * A wakeup only asks the regular admission/recovery path to recheck authority. */
import { MAX_PROVIDER_RESET_MS, agentTakeoverAvailable, providerSessionAccount, resolveTeamAgent, subagentProfileId, type RegisteredProject, type WorkItemState } from "../domain/index.js";
import { executionHoldKind, type TaskExecutionDecision, type OperationalDiagnosticEvent } from "../ports/index.js";

type Project = Pick<RegisteredProject, "team" | "id">;

interface Pending {
  readonly projectId: string;
  readonly workItemId: string;
  readonly callbacks: Map<string | undefined, () => Promise<void>>;
}
interface Window {
  until: string;
  readonly waiting: Map<string, Pending>;
}

function provider(project: Project, agentId: string): string {
  const agent = resolveTeamAgent(project.team, agentId);
  // Hosted profiles sharing one signed-in CLI share its quota, including across
  // projects and models. Separate configured accounts/backends stay independent.
  if (!agent?.runtimeKind || agent.runtimeKind === "custom-api" && !agent.providerProfileId)
    return JSON.stringify([project.id, agentId]);
  return providerSessionAccount(agent.runtimeKind, agent);
}
function coordinate(project: Project, task: string, generation: number, owner: string): string {
  return JSON.stringify([project.id, task, generation, owner]);
}

/** One shutdown-aware timer per provider account, shared between starts and retained continuations. */
export class ProviderSessionWaits {
  readonly #windows = new Map<string, Window>();
  // A timer belongs to an account. A choice belongs to one failed assignment,
  // even after its clock expires. A human retry creates a new generation.
  readonly #choices = new Map<string, { coordinate: string; account: string; decision: TaskExecutionDecision }>();
  constructor(private readonly deps: {
    readonly now: () => string;
    readonly waitUntil: (at: string) => Promise<boolean>;
    readonly changed: (projectId: string) => void;
    readonly record: (event: OperationalDiagnosticEvent) => Promise<void>;
  }) {}

  /** Retain the exact failed assignment until the user acts, including across
   * startup scans reconstructed from saved failure receipts. No timer retries it. */
  requireChoice(project: Project, agentId: string, workItemId: string, generation: number,
    cause: string | undefined, resetAt?: string): boolean {
    const kind = executionHoldKind(cause);
    if (!kind) return false;
    const until = kind === "provider" && resetAt && this.admits(resetAt) ? resetAt : undefined;
    if (until) this.observe(project, agentId, until);
    const account = provider(project, agentId);
    const key = coordinate(project, workItemId, generation, agentId);
    this.#windows.get(account)?.waiting.delete(key);
    const id = JSON.stringify([project.id, workItemId]);
    const old = this.#choices.get(id);
    const decision: TaskExecutionDecision = kind === "signIn" ? { signInRequired: true }
      : { usageLimit: kind, ...(until ? { providerResetAt: until } : {}) };
    if (old?.coordinate === key && old.account === account && old.decision.usageLimit === decision.usageLimit &&
        (!until || until === old.decision.providerResetAt)) return true;
    this.#choices.set(id, { coordinate: key, account, decision });
    this.deps.changed(project.id);
    this.#trace(kind === "signIn" ? "TASK_PROVIDER_SIGN_IN_REQUIRED" : "TASK_USAGE_LIMIT_DECISION_REQUIRED", project.id, workItemId);
    return true;
  }

  /** Only the current open assignment may present a decision or fence a command. */
  decision(project: Project, state: WorkItemState): TaskExecutionDecision | undefined {
    const owner = state.assignments.findLast(a => a.active)?.owner;
    if (owner?.kind !== "agent" || state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || state.reconciliationRequired) return;
    return this.#choice(project, owner.id, state.id, state.assignmentGeneration);
  }

  #choice(project: Project, agentId: string, workItemId: string, generation: number): TaskExecutionDecision | undefined {
    const entry = this.#choices.get(JSON.stringify([project.id, workItemId]));
    return entry && entry.coordinate === coordinate(project, workItemId, generation, agentId) &&
      entry.account === provider(project, agentId) ? entry.decision : undefined;
  }

  /** A human grant clears only its exact Task budget, never a provider quota. */
  clearTaskBudget(project: Project, state: WorkItemState): void {
    if (this.decision(project, state)?.usageLimit !== "task") return;
    this.#choices.delete(JSON.stringify([project.id, state.id]));
    this.deps.changed(project.id);
  }

  /** Eligibility only. The service must additionally check fresh local consent and
   * current authority before handing work off. Never spend another Task budget,
   * move a human-directed assignment, or return to the same provider account. */
  eligibleForManager(project: Project, state: WorkItemState): boolean {
    if (!this.#choices.size || state.lifecycle !== "IN_PROGRESS") return false;
    const manager = project.team.manager;
    const owner = state.assignments.findLast(a => a.active)?.owner;
    if (!manager?.runtimeKind || owner?.kind !== "agent" || state.executionContract?.humanDirection ||
        !agentTakeoverAvailable(state) || this.decision(project, state)?.usageLimit !== "provider" ||
        subagentProfileId(owner.id) === manager.id || this.limited(project, manager.id)) return false;
    const source = resolveTeamAgent(project.team, owner.id);
    return !!source?.runtimeKind && provider(project, owner.id) !== provider(project, manager.id);
  }

  /** Corrupt far-future records must not hold other Tasks. */
  admits(until: string): boolean {
    return Date.parse(until) - Date.parse(this.deps.now()) <= MAX_PROVIDER_RESET_MS;
  }

  /** Remember only a later absolute deadline. A replay of yesterday's receipt cannot extend a wait. */
  observe(project: Project, agentId: string, until: string): void {
    if (!this.admits(until) || Date.parse(until) <= Date.parse(this.deps.now())) return;
    const key = provider(project, agentId);
    const existing = this.#windows.get(key);
    if (existing) {
      if (Date.parse(until) > Date.parse(existing.until)) {
        existing.until = until;
        for (const id of new Set([...existing.waiting.values()].map(task => task.projectId))) this.deps.changed(id);
      }
      return;
    }
    const window: Window = { until, waiting: new Map() };
    this.#windows.set(key, window);
    void this.#wake(key, window);
  }

  /** Avoid taking a slot for a new reply while its recipient's account is limited. */
  limited(project: Project, agentId: string): boolean {
    const window = this.#windows.get(provider(project, agentId));
    return window !== undefined && Date.parse(window.until) > Date.parse(this.deps.now());
  }

  /** One recheck per assignment. Undelivered replies keep their own durable identities. */
  defer(project: Project, agentId: string, workItemId: string, generation: number,
    resume: () => Promise<void>, replyKey?: string): boolean {
    const window = this.#windows.get(provider(project, agentId));
    if (this.#choice(project, agentId, workItemId, generation)) return true;
    if (!window || Date.parse(window.until) <= Date.parse(this.deps.now())) return false;
    const key = coordinate(project, workItemId, generation, agentId);
    const previous = window.waiting.get(key);
    const entry = previous ?? { projectId: project.id, workItemId, callbacks: new Map<string | undefined, () => Promise<void>>() };
    entry.callbacks.set(replyKey, resume);
    if (!previous) {
      window.waiting.set(key, entry);
      this.deps.changed(project.id);
      this.#trace("TASK_PROVIDER_LIMIT_WAIT", project.id, workItemId, Date.parse(window.until) - Date.parse(this.deps.now()));
    }
    return true;
  }

  /** Show only a wait owned by this assignment. Ongoing turns and ordinary decisions remain independent. */
  resetAt(project: Project, state: WorkItemState): string | undefined {
    const owner = state.assignments.findLast(a => a.active)?.owner;
    if (owner?.kind !== "agent" || state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || state.reconciliationRequired) return undefined;
    const window = this.#windows.get(provider(project, owner.id));
    return window?.waiting.has(coordinate(project, state.id, state.assignmentGeneration, owner.id)) ? window.until : undefined;
  }

  async #wake(key: string, window: Window): Promise<void> {
    // An overlapping refusal can extend the window. Never wake early on a clock change.
    while (Date.parse(window.until) > Date.parse(this.deps.now())) {
      if (!await this.deps.waitUntil(window.until)) { this.#windows.delete(key); return; }
    }
    this.#windows.delete(key);
    for (const { projectId, workItemId, callbacks } of window.waiting.values()) {
      this.deps.changed(projectId);
      this.#trace("TASK_PROVIDER_LIMIT_RELEASED", projectId, workItemId);
      for (const resume of callbacks.values()) {
        void resume().catch(() => this.#trace("TASK_PROVIDER_LIMIT_RECHECK_FAILED", projectId, workItemId));
      }
    }
  }

  #trace(code: string, projectId: string, workItemId: string, remainingMs?: number): void {
    void this.deps.record({ code, projectId, workItemId, subsystem: "scheduler", stage: "providerSession",
      severity: code.endsWith("FAILED") ? "warning" : "info",
      ...(remainingMs === undefined ? {} : { counters: { remainingMs } }) }).catch(() => undefined);
  }
}
