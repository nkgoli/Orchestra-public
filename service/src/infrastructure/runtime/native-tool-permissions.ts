/** Route live native approvals through the current service-owned controller. */
import { isToolPermissionId, parseNativeToolPermission, type ProjectToolAutoApproval, type ProjectToolPermission,
  type ProjectToolPermissionSummary, type ToolPermissionDecision, type ToolPermissionReceipt } from "@orchestra/schemas/wire/tool-permissions";
import type { AgentTaskBinding } from "../../domain/index.js";
import type { AcpRuntimeHostClientPort } from "./acp-runtime-host-client.js";

/** A helper can ask for permission while its original owner is still active. No runtime authority crosses this link. */
export interface HelperPermissionOwner {
  readonly agentId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly current: () => Promise<boolean>;
}

export interface NativeToolPermissionSource {
  readonly binding: AgentTaskBinding;
  readonly agentId: string;
  readonly helperOwner?: HelperPermissionOwner;
  readonly client: Pick<AcpRuntimeHostClientPort, "request">;
}

type CheckAuthority = (binding: AgentTaskBinding, agentId: string, permissionId: string) => Promise<boolean>;

/** Display the helper's identity but validate the owning assignment and the helper's live turn independently. */
async function checkCurrent(source: NativeToolPermissionSource, check: CheckAuthority, permissionId: string): Promise<boolean> {
  const owner = source.helperOwner;
  if (!owner) return check(source.binding, source.agentId, permissionId);
  return await check({ ...source.binding, taskId: owner.taskId, attemptId: owner.attemptId }, owner.agentId, permissionId)
    && await owner.current();
}

type Discovery = { active: (projectId: string) => ReadonlySet<string>; current: CheckAuthority };
interface AutoApproval {
  readonly permissionId: string;
  readonly turnId: string;
  readonly current: CheckAuthority;
  cancelPoll?: () => void;
  polling?: boolean;
  wakeAgain?: boolean;
}
interface ObservedRequest {
  readonly item: ProjectToolPermission;
  readonly turnId?: string;
}
// Share full cards only while overlapping callers are still assembling a project response.
// A newer host list or a confirmed decision supersedes the older projection.
interface PendingReads {
  readers: number;
  latest?: readonly ObservedRequest[];
  readonly answered: Set<string>;
}
type Source = NativeToolPermissionSource & {
  reads?: PendingReads;
  snapshot?: Promise<readonly ObservedRequest[]>;
  wakeQueued?: boolean;
  decisionQueue?: Promise<void>;
  inbox?: Map<string, ProjectToolPermissionSummary>;
  lastListAt?: number;
  autoApproval?: AutoApproval;
  stoppedTurnId?: string;
};
interface RoutedRequest {
  readonly source: Source;
  readonly turnId?: string;
  defaultDecision?: AutomaticDecision | false;
}
interface ProjectApproval {
  readonly enabled: boolean;
  readonly version: number;
  readonly verify?: () => Promise<boolean>;
}
interface AutomaticDecision {
  readonly project?: ProjectApproval;
  cancel?: () => void;
}

const MAX_PROJECT_REQUESTS = 96;
const MAX_ROUTED_REQUESTS = 1024;
const ACTIVE_APPROVAL_POLL_MS = 750;
// Well inside the host's 30s transport allowance. Visible clients already check every 2s.
const BACKGROUND_POLL_MS = 3_000;
const scheduleTimer = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};
const projectKey = (tenantId: string, projectId: string): string => JSON.stringify([tenantId, projectId]);

export class NativeToolPermissionDirectory {
  readonly #projects = new Map<string, Map<string, Source>>();
  readonly #approvalPolicies = new Map<string, ProjectApproval>();
  readonly #requests = new Map<string, RoutedRequest>();
  #background: Discovery | undefined;
  #cancelDiscovery: (() => void) | undefined;
  #closed = false;

  constructor(
    private readonly schedule: (run: () => void) => () => void = run => scheduleTimer(run, ACTIVE_APPROVAL_POLL_MS),
    private readonly scheduleDefault: (run: () => void, delayMs: number) => () => void = scheduleTimer,
    private readonly now: () => number = Date.now,
  ) {}

  /** The service owns the decision window even while the desktop is hidden or showing another project. */
  watch(active: (projectId: string) => ReadonlySet<string>, current: CheckAuthority): void {
    if (this.#closed) return;
    this.#background = { active, current };
    this.#scheduleDiscovery();
  }

  /** Only the sidecar supplies saved human choices. A late load cannot undo a newer revocation. */
  setProjectApproval(tenantId: string, projectId: string, policy: { enabled: boolean; version: number },
    verify?: () => Promise<boolean>): void {
    if (this.#closed || typeof policy.enabled !== "boolean" || !Number.isSafeInteger(policy.version) ||
        policy.version < 0 || (policy.enabled && policy.version === 0)) return;
    const key = projectKey(tenantId, projectId);
    const previous = this.#approvalPolicies.get(key);
    if (previous && policy.version <= previous.version) return;
    this.#approvalPolicies.set(key, { enabled: policy.enabled, version: policy.version, ...(verify ? { verify } : {}) });
    const sources = this.#projects.get(key);
    if (!sources) return;
    for (const routed of this.#requests.values()) {
      const { binding } = routed.source;
      if (binding.tenantId !== tenantId || binding.projectId !== projectId || routed.defaultDecision === false) continue;
      if (previous?.enabled || policy.enabled) {
        this.#cancelDefault(routed);
        // Re-list against the new grant. A revoked request stays manual, even after another refresh.
        if (policy.enabled) delete routed.defaultDecision;
      }
    }
    if (policy.enabled && this.#background) {
      for (const source of sources.values()) delete source.lastListAt;
      this.#discover(sources, this.#background);
    }
    this.#rescheduleDiscovery();
  }

  #rescheduleDiscovery(): void {
    this.#cancelDiscovery?.();
    this.#cancelDiscovery = undefined;
    this.#scheduleDiscovery();
  }

  #scheduleDiscovery(): void {
    const background = this.#background;
    if (background === undefined || this.#projects.size === 0 || this.#cancelDiscovery !== undefined) return;
    const immediate = [...this.#projects.keys()].some(key => this.#approvalPolicies.get(key)?.enabled);
    this.#cancelDiscovery = this.scheduleDefault(() => {
      this.#cancelDiscovery = undefined;
      if (this.#background !== background) return;
      for (const sources of this.#projects.values()) this.#discover(sources, background);
      this.#scheduleDiscovery();
    }, immediate ? ACTIVE_APPROVAL_POLL_MS : BACKGROUND_POLL_MS);
  }

  #discover(sources: Map<string, Source>, background: Discovery): void {
    const first = sources.values().next().value;
    if (!first) return;
    const { tenantId, projectId } = first.binding;
    const project = projectKey(tenantId, projectId);
    const granted = this.#approvalPolicies.get(project)?.enabled;
    const cadence = granted ? ACTIVE_APPROVAL_POLL_MS : BACKGROUND_POLL_MS;
    let attempts: ReadonlySet<string>;
    try { attempts = background.active(projectId); }
    catch { return; }
    if (attempts.size === 0) return;
    const now = this.now();
    const due = new Set<string>();
    for (const [key, source] of sources) {
      const attemptId = source.helperOwner?.attemptId ?? source.binding.attemptId;
      if (attempts.has(attemptId) && source.autoApproval === undefined && source.snapshot === undefined &&
          (source.lastListAt === undefined || source.lastListAt > now || now - source.lastListAt >= cadence)) {
        // Reattached hosts may miss their wake-up. Honor a saved grant independently,
        // even if a different host is blocked returning its list of pending tools.
        if (granted) void this.#readSources(project, sources, [[key, source]], background.current).catch(() => undefined);
        else due.add(attemptId);
      }
    }
    if (due.size > 0) void this.list(tenantId, projectId, due, background.current).catch(() => undefined);
  }

  /** Fence pending snapshots, timers and in-flight authority checks before the service releases controllers. */
  close(): void {
    this.#closed = true;
    this.#background = undefined;
    this.#cancelDiscovery?.();
    this.#cancelDiscovery = undefined;
    for (const sources of this.#projects.values()) {
      for (const source of sources.values()) this.#stop(source);
      sources.clear();
    }
    this.#projects.clear();
    this.#approvalPolicies.clear();
    for (const id of this.#requests.keys()) this.#forget(id);
  }

  track(input: NativeToolPermissionSource): () => void {
    if (this.#closed) return () => {};
    const { projectId, tenantId, attemptId, taskId } = input.binding;
    const key = projectKey(tenantId, projectId);
    const sourceKey = JSON.stringify([taskId, attemptId]);
    const sources = this.#projects.get(key) ?? new Map<string, Source>();
    this.#projects.set(key, sources);
    const source: Source = { ...input };
    const retire = (owner: Source): void => {
      this.#stop(owner);
      for (const [id, routed] of this.#requests) if (routed.source === owner) this.#forget(id);
    };
    const previous = sources.get(sourceKey);
    if (previous !== undefined) retire(previous);
    sources.set(sourceKey, source);
    if (sources.size === 1 && this.#approvalPolicies.get(key)?.enabled) this.#rescheduleDiscovery();
    else this.#scheduleDiscovery();
    return () => {
      if (sources.get(sourceKey) === source) {
        sources.delete(sourceKey);
        if (sources.size === 0) this.#projects.delete(key);
        if (this.#projects.size === 0) {
          this.#cancelDiscovery?.();
          this.#cancelDiscovery = undefined;
        }
      }
      retire(source);
    };
  }

  /** A private runtime signal can only schedule a fresh read from the same tracked controller.
   * Polling remains available for older hosts, reattachment and backpressured streams. */
  permissionPending(binding: AgentTaskBinding, client: NativeToolPermissionSource["client"]): void {
    const project = projectKey(binding.tenantId, binding.projectId);
    const key = JSON.stringify([binding.taskId, binding.attemptId]);
    const sources = this.#projects.get(project);
    const source = sources?.get(key);
    if (!sources || !source || source.client !== client || source.wakeQueued || !this.#background) return;
    // A permission can arrive after an in-flight list was captured. Coalesce signals but
    // always fetch once after that snapshot, even if a foreground read just finished.
    source.wakeQueued = true;
    void Promise.resolve(source.snapshot).then(async () => {
      delete source.wakeQueued;
      const background = this.#background;
      if (!background || sources.get(key) !== source) return;
      const attempt = source.helperOwner?.attemptId ?? binding.attemptId;
      if (!background.active(binding.projectId).has(attempt)) return;
      const grant = source.autoApproval;
      if (grant) {
        if (grant.polling) { grant.wakeAgain = true; return; }
        grant.cancelPoll?.();
        await this.#approvePending(source, grant);
      } else {
        await this.#readSources(project, sources, [[key, source]], background.current);
      }
    }).catch(() => { /* A missed read leaves the prompt available for background discovery. */ });
  }

  /** Observe only what background discovery or the project already saw. Listing the host directly
   * would start its decision window and could schedule automatic approval while browsing the inbox. */
  observed(tenantId: string, projectId: string, activeAttempts?: ReadonlySet<string>): ProjectToolPermissionSummary[] {
    const sources = this.#projects.get(projectKey(tenantId, projectId));
    if (!sources) return [];
    const items: ProjectToolPermissionSummary[] = [];
    for (const source of sources.values()) {
      if (!source.inbox || (activeAttempts && !activeAttempts.has(source.helperOwner?.attemptId ?? source.binding.attemptId))) continue;
      for (const { autoApproveAt, ...item } of source.inbox.values()) {
        const route = this.#requests.get(item.permissionId);
        if (route?.source !== source || Date.parse(item.expiresAt) <= this.now() ||
            (route.turnId && source.autoApproval?.turnId === route.turnId)) continue;
        if (route.defaultDecision && route.defaultDecision.project) continue;
        items.push(autoApproveAt && route.defaultDecision ? { ...item, autoApproveAt } : item);
      }
    }
    return items.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)).slice(0, MAX_PROJECT_REQUESTS);
  }

  async list(tenantId: string, projectId: string, activeAttempts?: ReadonlySet<string>,
    current?: CheckAuthority): Promise<readonly ProjectToolPermission[]> {
    const project = projectKey(tenantId, projectId);
    const sources = this.#projects.get(project);
    if (sources === undefined) return [];
    const entries = [...sources.entries()].filter(([, source]) =>
      activeAttempts === undefined || activeAttempts.has(source.helperOwner?.attemptId ?? source.binding.attemptId));
    return this.#readSources(project, sources, entries, current);
  }

  /** Use the same host listing and grant checks for a single wake-up, the project UI and background polls. */
  async #readSources(project: string, sources: Map<string, Source>, entries: [string, Source][],
    current?: CheckAuthority): Promise<readonly ProjectToolPermission[]> {
    const policyAtRead = this.#approvalPolicies.get(project);
    const snapshots = await Promise.all(entries.map(([, source]) => {
      const reads: PendingReads = source.reads ??= { readers: 0, answered: new Set<string>() };
      reads.readers++;
      source.snapshot ??= this.#listFrom(source).then(items => {
        // Under continuous overlapping polls only the latest host list can still surface.
        for (const id of reads.answered) {
          if (!items.some(({ item }) => item.permissionId === id)) reads.answered.delete(id);
        }
        reads.latest = items;
        return items;
      }).finally(() => { delete source.snapshot; });
      return source.snapshot;
    }));
    const visible = snapshots.flatMap((items, index) => {
      const [key, source] = entries[index]!;
      const reads = source.reads!;
      if (--reads.readers === 0) delete source.reads;
      if (sources.get(key) !== source) return [];
      // A project poll may be waiting for another host long after a single-host wake
      // published a newer list. Return its still-live cards without touching their grants.
      const superseded = reads.latest !== items;
      if (!superseded) source.inbox?.clear();
      return (reads.latest ?? []).filter(({ item, turnId }) =>
        !reads.answered.has(item.permissionId) && Date.parse(item.expiresAt) > this.now() &&
        (turnId === undefined || source.autoApproval?.turnId !== turnId) &&
        (!superseded || source.inbox?.has(item.permissionId) && this.#requests.get(item.permissionId)?.source === source))
        .map(observed => ({ ...observed, source, superseded }));
    }).sort((left, right) => left.item.expiresAt.localeCompare(right.item.expiresAt)).slice(0, MAX_PROJECT_REQUESTS);
    return visible.map(({ item: { autoApproveAt, ...item }, source, turnId, superseded }) => {
      const { permissionId, agentId, workItemId, tool, expiresAt } = item;
      if (superseded) {
        const decision = this.#requests.get(permissionId)?.defaultDecision;
        return autoApproveAt && decision && !decision.project ? { ...item, autoApproveAt } : item;
      }
      source.inbox ??= new Map();
      source.inbox.set(permissionId, { permissionId, agentId, workItemId, tool, expiresAt,
        ...(autoApproveAt === undefined ? {} : { autoApproveAt }) });
      const prior = this.#requests.get(permissionId);
      if (prior !== undefined && prior.source !== source) this.#forget(permissionId);
      const routed: RoutedRequest = prior?.source === source ? prior : {
        source, ...(turnId === undefined ? {} : { turnId }),
      };
      this.#requests.delete(permissionId);
      this.#requests.set(permissionId, routed);
      if (this.#requests.size > MAX_ROUTED_REQUESTS) this.#forget(this.#requests.keys().next().value!);
      const policy = this.#approvalPolicies.get(project);
      // The list may have started before both an enable and its revocation.
      if (policy && !policy.enabled && policy.version > (policyAtRead?.version ?? 0)) this.#cancelDefault(routed);
      if (current === undefined || turnId === undefined || turnId !== routed.turnId ||
          source.stoppedTurnId === turnId || routed.defaultDecision === false) return item;
      if (policy?.enabled) {
        if (routed.defaultDecision === undefined) {
          const decision = { project: policy };
          routed.defaultDecision = decision;
          // Serialize on this host only. A slow helper must not stall an unrelated owner.
          // Each decision still rechecks the latest project consent and live assignment.
          source.decisionQueue = (source.decisionQueue ?? Promise.resolve()).then(() =>
            this.#applyDefault(permissionId, routed, current, decision));
        }
        return item;
      }
      if (autoApproveAt === undefined) return item;
      if (routed.defaultDecision === undefined) {
        const decision: AutomaticDecision = {};
        routed.defaultDecision = decision;
        decision.cancel = this.scheduleDefault(() => void this.#applyDefault(permissionId, routed, current, decision),
          Math.max(0, Date.parse(autoApproveAt) - this.now()));
      }
      return { ...item, autoApproveAt };
    });
  }

  autoApprovals(tenantId: string, projectId: string): readonly ProjectToolAutoApproval[] {
    const sources = this.#projects.get(projectKey(tenantId, projectId));
    if (sources === undefined) return [];
    return [...sources.values()].flatMap(source => source.autoApproval === undefined ? [] : [{
      permissionId: source.autoApproval.permissionId, agentId: source.agentId, workItemId: source.helperOwner?.taskId ?? source.binding.taskId,
    }]).slice(0, MAX_PROJECT_REQUESTS);
  }

  stopAutoApproval(tenantId: string, projectId: string, permissionId: string): ToolPermissionReceipt {
    const sources = this.#projects.get(projectKey(tenantId, projectId));
    const source = sources === undefined ? undefined :
      [...sources.values()].find(item => item.autoApproval?.permissionId === permissionId);
    if (source === undefined) return "expired";
    this.#stop(source);
    return "recorded";
  }

  async decide(tenantId: string, projectId: string, id: string, decision: ToolPermissionDecision,
    current: CheckAuthority): Promise<ToolPermissionReceipt> {
    const routed = this.#requests.get(id);
    if (routed === undefined) return "expired";
    const { binding } = routed.source;
    if (binding.tenantId !== tenantId || binding.projectId !== projectId) return "expired";
    this.#cancelDefault(routed);
    return this.#decide(id, routed, decision, current);
  }

  #cancelDefault(routed: RoutedRequest): void {
    if (routed.defaultDecision) routed.defaultDecision.cancel?.();
    routed.defaultDecision = false;
  }

  #forget(id: string): void {
    const routed = this.#requests.get(id);
    if (routed !== undefined) this.#cancelDefault(routed);
    this.#requests.delete(id);
  }

  async #applyDefault(id: string, routed: RoutedRequest, current: CheckAuthority, automatic: AutomaticDecision): Promise<void> {
    try {
      const result = await this.#decide(id, routed, automatic.project ? "allow" : "allowTurn", current, automatic);
      // Only a failed preflight is known to have sent nothing. A live project grant
      // may check eligibility again on the next poll. Never replay a host request,
      // a human choice, a revoked grant or the ten-minute turn fallback.
      if (result === "stale" && automatic.project && routed.defaultDecision === automatic) {
        delete routed.defaultDecision;
      }
    } catch {
      // A transient authority or storage failure can recover on the next fresh read.
      // The marker is cleared before dispatch, so a lost receipt is never retried.
      if (automatic.project && routed.defaultDecision === automatic) delete routed.defaultDecision;
    } finally {
      if (routed.defaultDecision === automatic) this.#cancelDefault(routed);
    }
  }

  async #decide(id: string, routed: RoutedRequest, decision: ToolPermissionDecision, current: CheckAuthority,
    automatic?: AutomaticDecision): Promise<ToolPermissionReceipt> {
    const { source, turnId } = routed;
    const enable = decision === "allowTurn";
    if (enable && turnId === undefined) return "expired";
    const stillPending = () => this.#requests.get(id) === routed && (!automatic ||
      (routed.defaultDecision === automatic && source.stoppedTurnId !== turnId && source.autoApproval?.turnId !== turnId &&
        (!automatic.project || this.#approvalPolicies.get(projectKey(source.binding.tenantId, source.binding.projectId)) === automatic.project)));
    if (!stillPending()) return "expired";
    if (decision !== "deny" && !await checkCurrent(source, current, id)) return "stale";
    if (automatic?.project?.verify && (!stillPending() || await automatic.project.verify() !== true)) return "stale";
    if (!stillPending()) return "expired";
    if (automatic) this.#cancelDefault(routed);
    const result = await source.client.request<{ status?: unknown; autoApprovalStarted?: unknown }>(
      "permissions.decide", { permissionId: id, decision, ...(enable || automatic ? { turnId } : {}), ...(automatic ? { automatic: true } : {}) });
    this.#settled(source, id, result.status);
    if (enable && turnId !== undefined && result.status === "recorded" && result.autoApprovalStarted === true &&
        this.#requests.get(id) === routed && source.autoApproval?.turnId !== turnId &&
        (!automatic || source.stoppedTurnId !== turnId)) {
      this.#stop(source);
      const grant: AutoApproval = { permissionId: id, turnId, current };
      source.autoApproval = grant;
      this.#schedule(source, grant);
    }
    return result.status === "recorded" || result.status === "conflict" ? result.status : "expired";
  }

  #settled(source: Source, id: string, status: unknown): void {
    if (status !== "recorded" && status !== "expired") return;
    source.inbox?.delete(id);
    source.reads?.answered.add(id);
  }

  #stop(source: Source): void {
    if (source.autoApproval === undefined) return;
    source.autoApproval.cancelPoll?.();
    source.stoppedTurnId = source.autoApproval.turnId;
    delete source.autoApproval;
  }

  #schedule(source: Source, grant: AutoApproval): void {
    grant.cancelPoll = this.schedule(() => void this.#approvePending(source, grant));
  }

  async #approvePending(source: Source, grant: AutoApproval): Promise<void> {
    if (source.autoApproval !== grant || grant.polling) return;
    grant.polling = true;
    try {
      const result = await source.client.request<unknown>("permissions.list", { turnId: grant.turnId });
      if (source.autoApproval !== grant) return;
      if (!Array.isArray(result) || result.length > 12 || !result.every(isToolPermissionId)) {
        this.#stop(source);
        return;
      }
      for (const permissionId of result) {
        const current = await checkCurrent(source, grant.current, permissionId);
        if (source.autoApproval !== grant) return;
        if (!current) {
          this.#stop(source);
          return;
        }
        const receipt = await source.client.request<{ status?: unknown }>("permissions.decide",
          { permissionId, decision: "allow", automatic: true, turnId: grant.turnId });
        this.#settled(source, permissionId, receipt?.status);
        if (source.autoApproval !== grant) return;
      }
    } catch {
      // Loss of the controller or its authority ends this opt-in. Any still-waiting prompt can be answered manually.
      if (source.autoApproval === grant) this.#stop(source);
    } finally {
      delete grant.polling;
      if (source.autoApproval === grant) {
        if (grant.wakeAgain) {
          delete grant.wakeAgain;
          void this.#approvePending(source, grant);
        } else this.#schedule(source, grant);
      }
    }
  }

  async #listFrom(source: Source): Promise<readonly ObservedRequest[]> {
    try {
      source.lastListAt = this.now();
      const result = await source.client.request<unknown>("permissions.list", { includeTurn: true });
      if (!Array.isArray(result) || result.length > 12) return [];
      return result.map(value => {
        const turnId = isToolPermissionId(value?.turnId) ? value.turnId : undefined;
        const item = { ...parseNativeToolPermission(value), agentId: source.agentId, workItemId: source.helperOwner?.taskId ?? source.binding.taskId };
        return turnId === undefined ? { item } : { item: { ...item, approveForTurn: true }, turnId };
      });
    } catch {
      // A stopped or detached runtime may disappear while listing. Its controller cannot apply a later decision.
      return [];
    }
  }
}
