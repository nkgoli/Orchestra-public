/** ADR-327: the human's adjustable limits — Settings values as one event-backed record, limits.json values read at start, and the limits in force. */
import {
  ADJUSTABLE_LIMIT_KEYS,
  ADJUSTABLE_LIMITS,
  adjustableLimits,
  applyLimitSettingsChange,
  isValidLimitValue,
  parseLimitSettingsChange,
  type AdjustableLimitKey,
  type AdjustableLimitsPort,
  type AdjustableLimitValues,
  type JsonObject,
  type LimitsFileReading,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";

const SETTINGS_AGGREGATE = "adjustable_limit_settings";

/** The Settings values a person changed, with the record version for optimistic updates. */
export interface LimitSettings {
  readonly version: number;
  /** Only the limits a person changed; every other limit is at its default. */
  readonly values: AdjustableLimitValues;
}

/** A human command's identity and replay fence. */
export interface LimitSettingsCommand {
  readonly subjectId: string;
  readonly correlationId: string;
  readonly idempotencyKey: string;
}

/**
 * The limits in force. Settings values are saved as one versioned record and apply from their next use; limits.json is read
 * once when Orchestra starts. Only a human command changes a Settings value; no agent path does.
 */
export class LimitSettingsService {
  #current: LimitSettings = { version: 0, values: {} };
  /** The limits every use site reads: a Settings value, else a limits.json value, else the default. */
  readonly limits: AdjustableLimitsPort;

  constructor(private readonly deps: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly settingsOwner: { readonly tenantId: string; readonly subjectId: string };
    /** limits.json as read when Orchestra started. */
    readonly file: LimitsFileReading;
  }) {
    this.limits = adjustableLimits(() => ({ ...deps.file.values, ...this.#current.values }));
  }

  /** limits.json as read when Orchestra started. */
  get file(): LimitsFileReading {
    return this.deps.file;
  }

  /** Read the saved Settings values into the limits in force; the service calls it once at start and after each change. */
  async load(): Promise<LimitSettings> {
    const [latest] = await this.deps.events.loadAggregate({ tenantId: this.deps.settingsOwner.tenantId,
      aggregateType: SETTINGS_AGGREGATE, aggregateId: this.deps.settingsOwner.subjectId, limit: 1 });
    this.#current = latest === undefined ? { version: 0, values: {} }
      : { version: latest.aggregate.sequence, values: savedValues((latest.payload as { values?: unknown }).values) };
    return this.#current;
  }

  /** The saved Settings values with their version. */
  settings(): Promise<LimitSettings> {
    return this.load();
  }

  /** Change some Settings values under the version fence; null returns a limit to its default. */
  async update(command: LimitSettingsCommand & { readonly expectedVersion: number; readonly values: unknown }): Promise<LimitSettings> {
    const change = parseLimitSettingsChange(command.values);
    const current = await this.load();
    const values = current.version === command.expectedVersion ? applyLimitSettingsChange(current.values, change) : current.values;
    const result = await this.deps.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: JSON.stringify({ expectedVersion: command.expectedVersion,
        change: Object.fromEntries(Object.keys(change).sort().map(key => [key, change[key as AdjustableLimitKey]])) }),
      expectedVersion: command.expectedVersion,
      event: {
        id: this.deps.ids.nextId(), schema: "orchestra.adjustableLimitSettings.event.v1",
        tenantId: this.deps.settingsOwner.tenantId, aggregateType: SETTINGS_AGGREGATE, aggregateId: this.deps.settingsOwner.subjectId,
        occurredAt: this.deps.clock.now(), actor: { kind: "human", id: command.subjectId }, correlationId: command.correlationId,
        classification: ["internal"], payload: { values } as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") {
      throw Object.assign(new Error("LIMIT_SETTINGS_CHANGED"), { statusCode: 409, orchestraReasonCode: "LIMIT_SETTINGS_CHANGED" });
    }
    return this.load();
  }
}

/** Saved values a later Orchestra no longer offers, or no longer accepts in Settings, fall back to their defaults. */
function savedValues(value: unknown): AdjustableLimitValues {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const saved = value as Record<string, unknown>;
  return Object.fromEntries(ADJUSTABLE_LIMIT_KEYS
    .filter(key => ADJUSTABLE_LIMITS[key].source === "settings" && isValidLimitValue(key, saved[key]))
    .map(key => [key, saved[key] as number])) as AdjustableLimitValues;
}
