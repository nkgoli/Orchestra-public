/** FR-COST-003. One on-device budget across all Agent, Task and helper attempts in a project. */
import type { ProjectBudgetView } from "@orchestra/schemas/wire";
import { ExecutionFailureError, type EventStorePort, type UsageTelemetryStorePort } from "../ports/index.js";

const TYPE = "project_budget";
const SCHEMA = "orchestra.project-budget.v1";
const MICRO_PER_CENT = 10_000;
const ZERO = { tokens: 0, microUsd: 0, unpriced: 0 };

type Position = ReturnType<UsageTelemetryStorePort["projectSpend"]>;
interface Limits {
  readonly tokenLimit: number | null;
  readonly costLimitCents: number | null;
}
interface State extends Limits {
  readonly version: number;
  readonly startedAt: string | null;
  readonly baseline: Position;
}
interface ProjectScope { readonly tenantId: string; readonly projectId: string }

function invalid(code: string, statusCode: number): never {
  throw Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
function scopeId({ tenantId, projectId }: ProjectScope): string {
  if (!tenantId || !projectId) invalid("PROJECT_BUDGET_INVALID", 400);
  return JSON.stringify([tenantId, projectId]);
}
function isLimit(value: unknown, scale = 1): value is number | null {
  return value === null || (typeof value === "number" && value > 0 && Number.isSafeInteger(value) && Number.isSafeInteger(value * scale));
}
function validPosition(value: unknown): value is Position {
  return typeof value === "object" && value !== null && Object.keys(ZERO).every(key => {
    const amount = (value as Record<string, unknown>)[key];
    return typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0;
  });
}

/** Read only the latest human decision and an indexed counter. Never sum overlapping attempts in process. */
export class ProjectBudgetService {
  constructor(private readonly deps: {
    readonly events: EventStorePort;
    readonly usage: Pick<UsageTelemetryStorePort, "projectSpend">;
    readonly now: () => string;
    readonly nextId: () => string;
  }) {}

  async #settings(scope: ProjectScope): Promise<State> {
    const aggregateId = scopeId(scope);
    const [event] = await this.deps.events.loadAggregate({
      tenantId: scope.tenantId, aggregateId, aggregateType: TYPE, limit: 1,
    });
    if (!event) return { tokenLimit: null, costLimitCents: null, version: 0, startedAt: null, baseline: ZERO };
    const { tokenLimit, costLimitCents, startedAt, baseline } = event.payload;
    if (event.tenantId !== scope.tenantId || event.schema !== SCHEMA || event.actor.kind !== "human" ||
        event.projectFeed !== undefined || event.runFeed !== undefined ||
        event.aggregate.type !== TYPE || event.aggregate.id !== aggregateId || !isLimit(tokenLimit) ||
        !Number.isSafeInteger(event.aggregate.sequence) || event.aggregate.sequence < 1 ||
        !isLimit(costLimitCents, MICRO_PER_CENT) || !validPosition(baseline) ||
        typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt))) invalid("PROJECT_BUDGET_UNAVAILABLE", 503);
    return { version: event.aggregate.sequence, tokenLimit, costLimitCents, startedAt, baseline };
  }

  #position({ tenantId, projectId }: ProjectScope): Position {
    const position = this.deps.usage.projectSpend(tenantId, projectId);
    if (!validPosition(position)) invalid("PROJECT_BUDGET_UNAVAILABLE", 503);
    return position;
  }

  async read(scope: ProjectScope): Promise<ProjectBudgetView> {
    const { baseline, ...settings } = await this.#settings(scope);
    const latest = settings.startedAt === null ? ZERO : this.#position(scope);
    const tokens = latest.tokens - baseline.tokens;
    const microUsd = latest.microUsd - baseline.microUsd;
    const unpriced = latest.unpriced - baseline.unpriced;
    if (!validPosition({ tokens, microUsd, unpriced })) invalid("PROJECT_BUDGET_UNAVAILABLE", 503);
    const reached = (settings.tokenLimit !== null && tokens >= settings.tokenLimit) ||
      (settings.costLimitCents !== null && microUsd >= settings.costLimitCents * MICRO_PER_CENT);
    return { projectId: scope.projectId, ...settings, tokens, microUsd, unpriced, reached };
  }

  /** An edit does not restart accounting. Reset moves the baseline and never deletes usage history. */
  async set(scope: ProjectScope, command: {
    readonly subjectId: string; readonly idempotencyKey: string; readonly expectedVersion: number;
    readonly tokenLimit: unknown; readonly costLimitCents: unknown; readonly reset: boolean;
  }): Promise<ProjectBudgetView> {
    const { subjectId, expectedVersion, tokenLimit, costLimitCents, reset } = command;
    if (!subjectId || !command.idempotencyKey || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
        !isLimit(tokenLimit) || !isLimit(costLimitCents, MICRO_PER_CENT) || typeof reset !== "boolean") invalid("PROJECT_BUDGET_INVALID", 400);
    const aggregateId = scopeId(scope);
    const current = await this.#settings(scope);
    const now = this.deps.now();
    const start = reset || current.startedAt === null;
    const baseline = start ? this.#position(scope) : current.baseline;
    const id = this.deps.nextId();
    const result = await this.deps.events.append({
      expectedVersion,
      idempotencyKey: JSON.stringify([TYPE, aggregateId, command.idempotencyKey]),
      idempotencyFingerprint: JSON.stringify([SCHEMA, aggregateId, subjectId, expectedVersion, tokenLimit, costLimitCents, reset]),
      event: { id, schema: SCHEMA, tenantId: scope.tenantId, aggregateId, aggregateType: TYPE, occurredAt: now,
        actor: { kind: "human", id: subjectId }, correlationId: id, classification: ["internal"],
        payload: { tokenLimit, costLimitCents, startedAt: start ? now : current.startedAt, baseline: { ...baseline } } },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") invalid("PROJECT_BUDGET_CHANGED", 409);
    return this.read(scope);
  }

  /** The same refusal stops new model dispatches even when an explicit retry has a fresh Task allowance. */
  async assertAvailable(scope: ProjectScope & { readonly taskId: string }): Promise<void> {
    let reached: boolean;
    try {
      reached = (await this.read(scope)).reached;
    } catch (error) {
      throw new ExecutionFailureError({ version: 1, cause: "PROJECT_BUDGET_UNAVAILABLE", stage: "admission",
        effect: "notStarted", recovery: "none", identity: { taskId: scope.taskId } }, error);
    }
    if (reached) throw new ExecutionFailureError({ version: 1, cause: "PROJECT_BUDGET_REACHED", stage: "admission",
      effect: "notStarted", recovery: "none", identity: { taskId: scope.taskId } });
  }
}
