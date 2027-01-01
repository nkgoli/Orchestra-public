/** Durable human input delivery and exact Stop-and-redirect sequencing. No Task lifecycle or provider choice is inferred here. */
import type { AgentInputDelivery, AgentInputIntent } from "@orchestra/schemas/wire";
import type { AgentAttemptControlPort } from "../ports/index.js";
import { isHumanSessionIdentity } from "../domain/index.js";
import type { ManagerAttentionAuthority, ManagerAttentionService } from "./manager-attention-service.js";
import type { ManagerTurnOwner } from "./manager-turn-owner.js";

/** Serialize commands for the same committed source; native uncertainty never becomes a second prompt. */
export class HumanAgentInputOwner {
  readonly #deliveries = new Map<string, Promise<void>>();
  readonly #admissions = new Map<string, Promise<void>>();
  readonly #dispatching = new Set<string>();
  constructor(private readonly dependencies: { readonly attention: ManagerAttentionService; readonly queue: ManagerTurnOwner;
    /** The human conversation has a distinct runtime; stale UI steering never injects human input into coordination. */
    readonly supportsConcurrentSessions?: boolean;
    readonly controls?: AgentAttemptControlPort; readonly authority: (projectId: string, sourceId: string) => ManagerAttentionAuthority }) {}

  /** Admit already-persisted input once, steering natively when supported and otherwise using the ordinary turn queue. */
  deliver(input: { projectId: string; sourceId: string; agentId: string; content: string; attachments?: boolean; intent?: AgentInputIntent }): Promise<void> {
    const key = JSON.stringify([input.projectId, input.sourceId]);
    const prior = this.#deliveries.get(key);
    if (prior !== undefined) return prior;
    // Preserve human admission order across delayed native acknowledgements.
    // The reservation ends when input is injected or queued, never at turn end.
    const preceding = this.#admissions.get(input.projectId);
    const result = preceding === undefined ? this.#deliver(input, key)
      : preceding.catch(() => undefined).then(() => this.#deliver(input, key));
    this.#admissions.set(input.projectId, result);
    const release = () => { if (this.#admissions.get(input.projectId) === result) this.#admissions.delete(input.projectId); };
    void result.then(release, release);
    this.#deliveries.set(key, result);
    void result.then(() => { if (this.#deliveries.get(key) === result) this.#deliveries.delete(key); }, () => undefined);
    // Keep uncertain outcomes cached. Durable consumed state survives controller restart.
    void result.catch(() => undefined);
    return result;
  }

  async #deliver(input: { projectId: string; sourceId: string; agentId: string; content: string; attachments?: boolean; intent?: AgentInputIntent }, key: string): Promise<void> {
    const authority = this.dependencies.authority(input.projectId, input.sourceId);
    this.#dispatching.add(key);
    try {
      const attention = await this.dependencies.attention.recordPending({ sourceId: input.sourceId, sourceKind: "humanMessage",
        agentInput: { agentId: input.agentId, ...(input.intent === undefined ? {} : { agentAttemptId: input.intent.agentAttemptId }), version: 1, state: "queued" } }, authority);
      if (attention.status === "consumed" || attention.agentInput === undefined || ["cancelled", "failed"].includes(attention.agentInput.state)) return;
      if (attention.agentInput.state === "delivered" && attention.agentInput.delivery === "steered") {
        await this.dependencies.attention.consume(input.sourceId, authority);
        return;
      }
      // An unacknowledged native injection is reconciled through its original run,
      // never admitted as a replacement prompt after service restart.
      if (attention.agentInput.state === "dispatching" && attention.agentInput.delivery === "steered") return;
      if (attention.agentInput.state === "queued" && input.intent !== undefined) {
        const controls = this.dependencies.controls;
        const attempts = controls?.observeActiveAttempts(input.projectId) ?? [];
        const active = attempts.find(turn => turn.agentId === input.intent!.agentId && turn.agentAttemptId === input.intent!.agentAttemptId);
        const concurrent = this.dependencies.supportsConcurrentSessions === true;
        // ADR-393: with two sessions the composer addresses the human session. A redirect stops the coordinator only while no
        // human-session turn runs, when the coordinator's work is what the human sees; aimed at it during the human session's
        // reply, it came from a view that changed and interrupts nothing, and the message waits for the human session.
        const humanTurnRunning = concurrent && attempts.some(turn => turn.agentId === input.intent!.agentId && isHumanSessionIdentity(turn.agentAttemptId));
        if (active !== undefined && input.intent.mode === "redirect") {
          if (!concurrent || isHumanSessionIdentity(active.agentAttemptId) || !humanTurnRunning) {
            await controls!.interrupt({ tenantId: authority.tenantId, projectId: input.projectId, ...input.intent,
              idempotencyKey: `redirect:${input.sourceId}` });
          }
        } else if (active?.state === "running" && input.intent.mode === "steer" && !input.attachments && controls?.steer !== undefined &&
            (!concurrent || isHumanSessionIdentity(active.agentAttemptId))) {
          const parent = this.dependencies.queue.activity(input.projectId, concurrent ? "human" : undefined);
          // A reply-only reconciliation cannot forward new human work. A stale composer intent must wait for its own ordinary turn.
          if (!(await this.#isReplyReconciliation(input.projectId, parent, authority))) {
            await this.dispatching(input.projectId, input.sourceId, "steered", parent?.sourceMessageId);
            if (await controls.steer({ projectId: input.projectId, agentId: input.intent.agentId,
                agentAttemptId: input.intent.agentAttemptId, inputId: input.sourceId, content: input.content })) {
              await this.delivered(input.projectId, input.sourceId, "steered", input.intent);
              return;
            }
            const current = await this.dependencies.attention.read({ tenantId: authority.tenantId, projectId: input.projectId, sourceId: input.sourceId });
            if (current?.agentInput?.state !== "dispatching") return;
            // Only a definite no-injection acknowledgement permits ordinary FIFO admission.
            await this.dependencies.attention.updateAgentInput({ sourceId: input.sourceId, expectedVersion: current.agentInput.version,
              state: "queued", idempotencyKey: `queued:${input.sourceId}:${current.agentInput.version}` }, authority);
          }
        }
      }
      this.dependencies.queue.queue({ projectId: input.projectId, sourceMessageId: input.sourceId, trigger: "humanMessage", sessionKind: attention.sessionKind ?? "human", content: input.content });
    } catch (error) {
      await this.failed(input.projectId, input.sourceId).catch(() => undefined);
      throw error;
    } finally { this.#dispatching.delete(key); }
  }

  /** A stopped reply-only turn retains its purpose through its durable failure, even after its original attention was consumed. */
  async #isReplyReconciliation(projectId: string, parent: ReturnType<ManagerTurnOwner["activity"]>, authority: ManagerAttentionAuthority): Promise<boolean> {
    if (parent === undefined) return false;
    const current = await this.dependencies.attention.read({ tenantId: authority.tenantId, projectId, sourceId: parent.sourceMessageId });
    if (parent.trigger === "replyReconciliation" || current?.sourceKind === "replyReconciliation") return true;
    if (current?.managerTurnFailure === undefined) return false;
    const original = await this.dependencies.attention.read({ tenantId: authority.tenantId, projectId, sourceId: current.managerTurnFailure.sourceMessageId });
    return original?.sourceKind === "replyReconciliation";
  }

  /** Record actual native admission, including compatible hosts' first model/tool observation. */
  async delivered(projectId: string, sourceId: string, delivery: "prompt" | "steered" = "prompt",
    identity?: { readonly agentId: string; readonly agentAttemptId: string }): Promise<void> {
    const authority = this.dependencies.authority(projectId, sourceId);
    const attention = await this.dependencies.attention.read({ tenantId: authority.tenantId, projectId, sourceId });
    if (attention?.agentInput === undefined) return;
    if (delivery === "steered" && (identity?.agentId !== attention.agentInput.agentId || identity?.agentAttemptId !== attention.agentInput.agentAttemptId)) throw new Error("AGENT_INPUT_TARGET_CONFLICT");
    if (attention.agentInput.state !== "delivered") await this.dependencies.attention.updateAgentInput({ sourceId, expectedVersion: attention.agentInput.version,
      state: "delivered", idempotencyKey: `delivered:${sourceId}:${attention.agentInput.version}`, delivery }, authority);
    if (delivery === "steered") {
      await this.dependencies.attention.consume(sourceId, authority);
      this.#deliveries.delete(JSON.stringify([projectId, sourceId]));
    }
  }

  /** Durable reservation survives a controller restart between native submission and acknowledgement. */
  async dispatching(projectId: string, sourceId: string, delivery: "prompt" | "steered" = "prompt", parentTurnSourceId?: string): Promise<void> {
    const authority = this.dependencies.authority(projectId, sourceId);
    const attention = await this.dependencies.attention.read({ tenantId: authority.tenantId, projectId, sourceId });
    if (attention?.agentInput?.state !== "queued") return;
    await this.dependencies.attention.updateAgentInput({ sourceId, expectedVersion: attention.agentInput.version,
      ...(parentTurnSourceId === undefined ? {} : { parentTurnSourceId }),
      state: "dispatching", delivery, idempotencyKey: `dispatching:${sourceId}:${attention.agentInput.version}` }, authority);
  }

  /** Preserve unconfirmed delivery without treating it as permission to submit another prompt. */
  async failed(projectId: string, sourceId: string): Promise<void> {
    const authority = this.dependencies.authority(projectId, sourceId);
    const attention = await this.dependencies.attention.read({ tenantId: authority.tenantId, projectId, sourceId });
    if (attention?.agentInput === undefined || !["queued", "dispatching"].includes(attention.agentInput.state)) return;
    await this.dependencies.attention.updateAgentInput({ sourceId, expectedVersion: attention.agentInput.version,
      state: "failed", idempotencyKey: `failed:${sourceId}:${attention.agentInput.version}` }, authority);
  }

  /** Cancel only queued input, preserving its chat message and reserving the queue before the durable append. */
  async cancel(input: { projectId: string; sourceMessageId: string; expectedVersion: number; idempotencyKey: string }): Promise<AgentInputDelivery> {
    if (this.#dispatching.has(JSON.stringify([input.projectId, input.sourceMessageId]))) throw Object.assign(new Error("AGENT_INPUT_DELIVERY_IN_PROGRESS"), { statusCode: 409 });
    try {
      return await this.dependencies.queue.cancelQueued(input.projectId, input.sourceMessageId, () => this.dependencies.attention.updateAgentInput({
        sourceId: input.sourceMessageId, expectedVersion: input.expectedVersion, idempotencyKey: input.idempotencyKey, state: "cancelled" },
        this.dependencies.authority(input.projectId, input.sourceMessageId)));
    } catch (error) { throw Object.assign(error instanceof Error ? error : new Error("AGENT_INPUT_FAILED"), { statusCode: error instanceof Error && error.message === "AGENT_INPUT_NOT_FOUND" ? 404 : 409 }); }
  }
}
