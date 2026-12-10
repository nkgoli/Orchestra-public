/** Route live native approvals through the current service-owned controller. */
import { isToolPermissionId, parseNativeToolPermission, type ProjectToolAutoApproval, type ProjectToolPermission,
  type ToolPermissionDecision, type ToolPermissionReceipt } from "@orchestra/schemas/wire/tool-permissions";
import type { AgentTaskBinding } from "../../domain/index.js";
import type { AcpRuntimeHostClientPort } from "./acp-runtime-host-client.js";

export interface NativeToolPermissionSource {
  readonly binding: AgentTaskBinding;
  readonly agentId: string;
  readonly client: Pick<AcpRuntimeHostClientPort, "request">;
}

type CheckAuthority = (binding: AgentTaskBinding, agentId: string, permissionId: string) => Promise<boolean>;
interface AutoApproval {
  readonly permissionId: string;
  readonly turnId: string;
  readonly current: CheckAuthority;
  cancelPoll?: () => void;
}
interface ObservedRequest {
  readonly item: ProjectToolPermission;
  readonly turnId?: string;
}
type Source = NativeToolPermissionSource & {
  snapshot?: Promise<readonly ObservedRequest[]>;
  autoApproval?: AutoApproval;
  stoppedTurnId?: string;
};
interface RoutedRequest {
  readonly source: Source;
  readonly turnId?: string;
  defaultDecision?: { readonly cancel: () => void } | false;
}

const MAX_PROJECT_REQUESTS = 96;
const MAX_ROUTED_REQUESTS = 1024;
const ACTIVE_APPROVAL_POLL_MS = 750;
const scheduleTimer = (run: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};
const projectKey = (tenantId: string, projectId: string): string => JSON.stringify([tenantId, projectId]);

export class NativeToolPermissionDirectory {
  readonly #projects = new Map<string, Map<string, Source>>();
  readonly #requests = new Map<string, RoutedRequest>();

  constructor(
    private readonly schedule: (run: () => void) => () => void = run => scheduleTimer(run, ACTIVE_APPROVAL_POLL_MS),
    private readonly scheduleDefault: (run: () => void, delayMs: number) => () => void = scheduleTimer,
    private readonly now: () => number = Date.now,
  ) {}

  track(input: NativeToolPermissionSource): () => void {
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
    return () => {
      if (sources.get(sourceKey) === source) {
        sources.delete(sourceKey);
        if (sources.size === 0) this.#projects.delete(key);
      }
      retire(source);
    };
  }

  async list(tenantId: string, projectId: string, activeAttempts?: ReadonlySet<string>,
    current?: CheckAuthority): Promise<readonly ProjectToolPermission[]> {
    const sources = this.#projects.get(projectKey(tenantId, projectId));
    if (sources === undefined) return [];
    const entries = [...sources.entries()].filter(([, source]) =>
      activeAttempts === undefined || activeAttempts.has(source.binding.attemptId));
    const snapshots = await Promise.all(entries.map(([, source]) => {
      source.snapshot ??= this.#listFrom(source).finally(() => { delete source.snapshot; });
      return source.snapshot;
    }));
    const visible = snapshots.flatMap((items, index) => {
      const [key, source] = entries[index]!;
      return sources.get(key) === source ? items
        .filter(({ turnId }) => turnId === undefined || source.autoApproval?.turnId !== turnId)
        .map(observed => ({ ...observed, source })) : [];
    }).sort((left, right) => left.item.expiresAt.localeCompare(right.item.expiresAt)).slice(0, MAX_PROJECT_REQUESTS);
    return visible.map(({ item: { autoApproveAt, ...item }, source, turnId }) => {
      const { permissionId } = item;
      const prior = this.#requests.get(permissionId);
      if (prior !== undefined && prior.source !== source) this.#forget(permissionId);
      const routed: RoutedRequest = prior?.source === source ? prior : {
        source, ...(turnId === undefined ? {} : { turnId }),
      };
      this.#requests.delete(permissionId);
      this.#requests.set(permissionId, routed);
      if (this.#requests.size > MAX_ROUTED_REQUESTS) this.#forget(this.#requests.keys().next().value!);
      if (current === undefined || turnId === undefined || source.stoppedTurnId === turnId ||
          autoApproveAt === undefined || routed.defaultDecision === false) return item;
      routed.defaultDecision ??= { cancel: this.scheduleDefault(
        () => void this.#applyDefault(permissionId, routed, current),
        Math.max(0, Date.parse(autoApproveAt) - this.now()),
      ) };
      return { ...item, autoApproveAt };
    });
  }

  autoApprovals(tenantId: string, projectId: string): readonly ProjectToolAutoApproval[] {
    const sources = this.#projects.get(projectKey(tenantId, projectId));
    if (sources === undefined) return [];
    return [...sources.values()].flatMap(source => source.autoApproval === undefined ? [] : [{
      permissionId: source.autoApproval.permissionId, agentId: source.agentId, workItemId: source.binding.taskId,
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
    if (routed.defaultDecision) routed.defaultDecision.cancel();
    routed.defaultDecision = false;
  }

  #forget(id: string): void {
    const routed = this.#requests.get(id);
    if (routed !== undefined) this.#cancelDefault(routed);
    this.#requests.delete(id);
  }

  async #applyDefault(id: string, routed: RoutedRequest, current: CheckAuthority): Promise<void> {
    try {
      await this.#decide(id, routed, "allowTurn", current, true);
    } catch {
      // The live controller may have gone away. An individual choice remains available if it is still current.
    } finally {
      this.#cancelDefault(routed);
    }
  }

  async #decide(id: string, routed: RoutedRequest, decision: ToolPermissionDecision, current: CheckAuthority,
    automatic = false): Promise<ToolPermissionReceipt> {
    const { source, turnId } = routed;
    const enable = decision === "allowTurn";
    if (enable && turnId === undefined) return "expired";
    const stillPending = () => this.#requests.get(id) === routed && (!automatic ||
      (routed.defaultDecision && source.stoppedTurnId !== turnId && source.autoApproval?.turnId !== turnId));
    if (!stillPending()) return "expired";
    if (decision !== "deny" && !await current(source.binding, source.agentId, id)) return "stale";
    if (!stillPending()) return "expired";
    const result = await source.client.request<{ status?: unknown; autoApprovalStarted?: unknown }>(
      "permissions.decide", { permissionId: id, decision, ...(enable ? { turnId } : {}), ...(automatic ? { automatic } : {}) });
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
    try {
      const result = await source.client.request<unknown>("permissions.list", { turnId: grant.turnId });
      if (source.autoApproval !== grant) return;
      if (!Array.isArray(result) || result.length > 12 || !result.every(isToolPermissionId)) {
        this.#stop(source);
        return;
      }
      for (const permissionId of result) {
        const current = await grant.current(source.binding, source.agentId, permissionId);
        if (source.autoApproval !== grant) return;
        if (!current) {
          this.#stop(source);
          return;
        }
        await source.client.request("permissions.decide", { permissionId, decision: "allow", automatic: true, turnId: grant.turnId });
        if (source.autoApproval !== grant) return;
      }
      this.#schedule(source, grant);
    } catch {
      // Loss of the controller or its authority ends this opt-in. Any still-waiting prompt can be answered manually.
      if (source.autoApproval === grant) this.#stop(source);
    }
  }

  async #listFrom(source: Source): Promise<readonly ObservedRequest[]> {
    try {
      const result = await source.client.request<unknown>("permissions.list", { includeTurn: true });
      if (!Array.isArray(result) || result.length > 12) return [];
      return result.map(value => {
        const turnId = isToolPermissionId(value?.turnId) ? value.turnId : undefined;
        const item = { ...parseNativeToolPermission(value), agentId: source.agentId, workItemId: source.binding.taskId };
        return turnId === undefined ? { item } : { item: { ...item, approveForTurn: true }, turnId };
      });
    } catch {
      // A stopped or detached runtime may disappear while listing. Its controller cannot apply a later decision.
      return [];
    }
  }
}
