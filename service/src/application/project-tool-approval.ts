/** NFR-SEC-001: independent, revocable local consent for tool approval and Manager takeover in one project. */
import type { EventStorePort } from "../ports/index.js";

// Keep legacy tool consent and takeover separate, including aggregate versions and retry receipts.
const GRANTS = {
  tools: { type: "project_tool_approval", schema: "orchestra.project-tool-approval.v1", error: "PROJECT_TOOL_APPROVAL" },
  managerTakeover: { type: "project_manager_takeover", schema: "orchestra.project-manager-takeover.v1", error: "PROJECT_MANAGER_TAKEOVER" },
} as const;

// SQLite allocates aggregate sequences by type and ID across all tenants.
const scope = (tenantId: string, projectId: string) => JSON.stringify([tenantId, projectId]);

interface ToolApprovalState {
  readonly enabled: boolean;
  readonly version: number;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function refuse(code: string, statusCode: number): never {
  throw Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Do not cache grants. A subsequent decision must see a completed revocation. */
export class ProjectToolApproval {
  readonly #grant: (typeof GRANTS)[keyof typeof GRANTS];
  constructor(private readonly deps: {
    readonly purpose?: keyof typeof GRANTS;
    readonly events: EventStorePort;
    readonly now: () => string;
    readonly nextId: () => string;
  }) {
    this.#grant = GRANTS[deps.purpose ?? "tools"];
  }

  /** Only an exact local human record can enable the setting. Never fall back to an older grant. */
  async read(tenantId: string, projectId: string): Promise<ToolApprovalState> {
    if (!validId(tenantId) || !validId(projectId)) refuse(this.#grant.error + "_INVALID", 400);
    const aggregateId = scope(tenantId, projectId);
    const [event] = await this.deps.events.loadAggregate({ tenantId, aggregateType: this.#grant.type, aggregateId, limit: 1 });
    if (!event || event.tenantId !== tenantId || event.aggregate?.type !== this.#grant.type || event.aggregate.id !== aggregateId ||
        !Number.isSafeInteger(event.aggregate.sequence) || event.aggregate.sequence < 1) {
      return { enabled: false, version: 0 };
    }
    const enabled = event.schema === this.#grant.schema && event.projectFeed === undefined && event.runFeed === undefined &&
      event.actor?.kind === "human" && validId(event.actor.id) &&
      event.payload?.["enabled"] === true && Object.keys(event.payload).length === 1;
    return { enabled, version: event.aggregate.sequence };
  }

  /** The authenticated local route supplies the human identity. Keep this device's consent out of project archives. */
  async set(tenantId: string, projectId: string, subjectId: string, command: {
    readonly enabled: boolean;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
  }): Promise<ToolApprovalState> {
    if (!validId(tenantId) || !validId(projectId) || !validId(subjectId) || !validId(command?.idempotencyKey) ||
        typeof command.enabled !== "boolean" || !Number.isSafeInteger(command.expectedVersion) ||
        command.expectedVersion < 0 || command.expectedVersion >= Number.MAX_SAFE_INTEGER) {
      refuse(this.#grant.error + "_INVALID", 400);
    }
    const { enabled, expectedVersion, idempotencyKey } = command;
    const id = this.deps.nextId();
    const result = await this.deps.events.append({
      expectedVersion,
      // The durable receipt table shares one key space across tenants and projects.
      idempotencyKey: JSON.stringify([this.#grant.type, tenantId, projectId, idempotencyKey]),
      idempotencyFingerprint: JSON.stringify([this.#grant.schema, tenantId, projectId, subjectId, expectedVersion, enabled]),
      event: { id, schema: this.#grant.schema, tenantId, aggregateType: this.#grant.type, aggregateId: scope(tenantId, projectId),
        actor: { kind: "human", id: subjectId }, occurredAt: this.deps.now(), correlationId: id,
        classification: ["internal"], payload: { enabled } },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") refuse(this.#grant.error + "_CHANGED", 409);
    // A late replay of an Enable after a Disable returns the current state, never the old receipt's authority.
    return this.read(tenantId, projectId);
  }
}
