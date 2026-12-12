/** ADR-383: durable human Pause/Resume intent, independent of Task lifecycle and provider failures. */
import { subagentProfileId, type ActorRef, type CommittedDomainEvent, type JsonObject } from "../domain/index.js";
import { ExecutionFailureError, type EventStorePort } from "../ports/index.js";

export interface AgentExecutionIntent { readonly agentId: string; readonly version: number; readonly paused: boolean;
  readonly resumeAttempts: readonly { readonly taskId: string; readonly attemptId: string }[]; readonly resumeFailures: readonly string[] }
export const AGENT_EXECUTION_CONTROL_SCHEMA = "orchestra.agent-execution.control.v1";
export const AGENT_EXECUTION_CONTROL_AGGREGATE = "agent_execution_control";

/** A pause is a human hold, never a failed Task or a grant to replay an effect. */
export class AgentExecutionPausedError extends ExecutionFailureError {
  constructor() { super({ version: 1, cause: "AGENT_EXECUTION_PAUSED", stage: "admission", effect: "notStarted", recovery: "none", identity: {} }); }
}

/** Persist each addressed hold before interrupting; restore it before any admission after restart. */
export class AgentExecutionControlService {
  readonly #intents = new Map<string, AgentExecutionIntent>();
  constructor(private readonly deps: { readonly tenantId: string; readonly events: EventStorePort;
    readonly now: () => string; readonly createId: () => string; readonly digest: (value: string) => string }) {}

  async read(projectId: string, agentId: string): Promise<AgentExecutionIntent> {
    const key = this.key(projectId, agentId);
    const [event] = await this.deps.events.loadAggregate({ tenantId: this.deps.tenantId,
      aggregateType: AGENT_EXECUTION_CONTROL_AGGREGATE, aggregateId: key, limit: 1 });
    const raw = event?.payload["resumeAttempts"];
    const resumeAttempts = Array.isArray(raw) ? raw.flatMap(value => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
      return typeof value["taskId"] === "string" && typeof value["attemptId"] === "string"
        ? [{ taskId: value["taskId"], attemptId: value["attemptId"] }] : [];
    }) : [];
    const rawFailures = event?.payload["resumeFailures"];
    const resumeFailures = Array.isArray(rawFailures) ? rawFailures.filter((value): value is string => typeof value === "string") : [];
    const intent = { agentId, version: event?.aggregate.sequence ?? 0, paused: event?.payload["paused"] === true, resumeAttempts, resumeFailures };
    if ((this.#intents.get(key)?.version ?? -1) <= intent.version) this.#intents.set(key, intent);
    return this.#intents.get(key)!;
  }

  /** Both the human-set profile and a separately addressed spawned subagent may hold a turn. */
  async paused(projectId: string, agentId: string): Promise<boolean> {
    const profileId = subagentProfileId(agentId);
    const own = await this.read(projectId, agentId);
    return own.paused || profileId !== agentId && (await this.read(projectId, profileId)).paused;
  }

  /** Only the exact attempt the human resumed gets cancellation-continuation authority. */
  async resumes(projectId: string, agentId: string, taskId: string, attemptId: string | undefined): Promise<boolean> {
    return await this.resumeReceipt(projectId, agentId, taskId, attemptId) !== undefined;
  }

  /** Repeated reads of the same human Resume have one identity. A later Resume can name the very same attempt. */
  async resumeReceipt(projectId: string, agentId: string, taskId: string, attemptId: string | undefined): Promise<string | undefined> {
    if (attemptId === undefined) return undefined;
    const versions: number[] = [];
    let authorized = false;
    for (const id of new Set([agentId, subagentProfileId(agentId)])) {
      const intent = await this.read(projectId, id);
      if (intent.paused) return undefined;
      versions.push(intent.version);
      authorized ||= intent.resumeAttempts.some(value => value.taskId === taskId && value.attemptId === attemptId);
    }
    return authorized ? JSON.stringify([agentId, attemptId, ...versions]) : undefined;
  }

  /** A committed Resume authorizes only the stopped Manager failure it observed, even after a crash. */
  async resumesFailure(projectId: string, agentId: string, attentionSourceId: string): Promise<boolean> {
    const intent = await this.read(projectId, agentId);
    return !intent.paused && intent.resumeFailures.includes(attentionSourceId);
  }

  cachedPaused(projectId: string, agentId: string): boolean {
    return this.#intents.get(this.key(projectId, agentId))?.paused === true ||
      this.#intents.get(this.key(projectId, subagentProfileId(agentId)))?.paused === true;
  }

  /** Read-only cockpit view. Keep profile and child holds separate, even before the first control read after restart. */
  projectedPause(projectId: string, events: readonly CommittedDomainEvent[]): (agentId: string) => boolean {
    const saved = new Map<string, Pick<AgentExecutionIntent, "version" | "paused">>();
    for (const event of events) {
      if (event.aggregate.type !== AGENT_EXECUTION_CONTROL_AGGREGATE || event.schema !== AGENT_EXECUTION_CONTROL_SCHEMA ||
          event.tenantId !== this.deps.tenantId || event.projectFeed?.projectId !== projectId) continue;
      const agentId = event.payload["agentId"];
      const paused = event.payload["paused"];
      if (typeof agentId !== "string" || typeof paused !== "boolean" || event.aggregate.id !== this.key(projectId, agentId)) continue;
      const version = event.aggregate.sequence;
      if (version > (saved.get(agentId)?.version ?? 0)) saved.set(agentId, { version, paused });
    }
    return agentId => {
      const intent = this.#intents.get(this.key(projectId, agentId));
      const snapshot = saved.get(agentId);
      return intent !== undefined && intent.version > (snapshot?.version ?? 0) ? intent.paused : snapshot?.paused === true;
    };
  }

  /** Called again immediately before a provider invocation to close the preparation race. */
  async assertRunning(projectId: string, agentId: string): Promise<void> {
    if (await this.paused(projectId, agentId)) throw new AgentExecutionPausedError();
  }

  async update(projectId: string, agentId: string, input: { readonly paused: boolean; readonly expectedVersion: number;
    readonly idempotencyKey: string; readonly actor: ActorRef; readonly correlationId: string;
    readonly resumeFailures?: readonly string[]; readonly resumeAttempts?: AgentExecutionIntent["resumeAttempts"] }): Promise<AgentExecutionIntent & { readonly changed: boolean }> {
    const result = await this.deps.events.append({ expectedVersion: input.expectedVersion, idempotencyKey: input.idempotencyKey,
      idempotencyFingerprint: this.deps.digest(JSON.stringify([projectId, agentId, input.expectedVersion, input.paused])),
      event: { id: this.deps.createId(), schema: AGENT_EXECUTION_CONTROL_SCHEMA, tenantId: this.deps.tenantId,
        aggregateType: AGENT_EXECUTION_CONTROL_AGGREGATE, aggregateId: this.key(projectId, agentId), projectId,
        occurredAt: this.deps.now(), actor: input.actor, correlationId: input.correlationId,
        classification: ["internal"], payload: { agentId, paused: input.paused, resumeAttempts: input.paused ? [] : [...input.resumeAttempts ?? []], resumeFailures: input.paused ? [] : [...input.resumeFailures ?? []] } as unknown as JsonObject } });
    if (result.status !== "appended" && result.status !== "deduplicated") {
      throw Object.assign(new Error("AGENT_EXECUTION_CONTROL_CHANGED"), { statusCode: 409 });
    }
    return { ...await this.read(projectId, agentId), changed: result.status === "appended" };
  }
  private key(projectId: string, agentId: string): string { return `agent-execution:${JSON.stringify([projectId, agentId])}`; }
}
