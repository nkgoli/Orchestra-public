/** REQ-1/FR-COST-003: record normalized provider usage at the integration boundary. Capture is best-effort and never replaces the provider result; no credentials, prompts or response content are retained. */
import type { UsageTelemetryRecord, UsageProvider } from "../domain/index.js";
import { normalizeProviderUsage, normalizeUsageEvent, type UsageModelPricing } from "../domain/index.js";
import type { UsageTelemetryStorePort, ClockPort, IdGeneratorPort } from "../ports/index.js";

/** Attribution for one captured request. */
export interface UsageCaptureContext {
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  /** ADR-256: the turn (agent input) that spent these tokens. */
  readonly turnId?: string;
  /** Trusted provider observation identity, already scoped to its execution; retained replays use the same id. */
  readonly eventId?: string;
  readonly provider: UsageProvider;
  readonly model: string;
  readonly pricing?: UsageModelPricing;
}

/** Records normalized usage without ever failing the provider request. */
export class UsageTelemetryService {
  readonly #store: UsageTelemetryStorePort;
  readonly #clock: ClockPort;
  readonly #ids: IdGeneratorPort;

  /** Retain the durable store and injected clock/IDs for deterministic capture. */
  constructor(options: {
    readonly store: UsageTelemetryStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
  }) {
    this.#store = options.store;
    this.#clock = options.clock;
    this.#ids = options.ids;
  }

  /** Normalize and persist one provider response body; a capture failure is swallowed. */
  capture(context: UsageCaptureContext, raw: unknown): void {
    try {
      const measurement = normalizeProviderUsage(context.provider, raw, context.pricing, context.model);
      this.#persist(context, measurement);
    } catch {
      // Telemetry is evidence about the path, never part of the path's authority.
    }
  }

  /** Normalize and persist an already-parsed `UsageReported` event; a capture failure is swallowed. */
  captureEvent(
    context: Omit<UsageCaptureContext, "pricing">,
    event: Parameters<typeof normalizeUsageEvent>[1],
  ): void {
    try {
      this.#persist(context, normalizeUsageEvent(context.provider, event, context.model));
    } catch {
      // Telemetry is evidence about the path, never part of the path's authority.
    }
  }

  /** Build and append one durable record from a normalized measurement. */
  #persist(
    context: Omit<UsageCaptureContext, "pricing">,
    measurement: ReturnType<typeof normalizeProviderUsage>,
  ): void {
    const now = this.#clock.now();
    const record: UsageTelemetryRecord = {
      id: context.eventId ?? this.#ids.nextId(),
      tenantId: context.tenantId,
      projectId: context.projectId,
      taskId: context.taskId ?? null,
      attemptId: context.attemptId ?? null,
      turnId: context.turnId ?? null,
      provider: context.provider,
      model: context.model,
      inputTokens: measurement.inputTokens,
      outputTokens: measurement.outputTokens,
      cacheReadTokens: measurement.cacheReadTokens,
      cacheWriteTokens: measurement.cacheWriteTokens ?? null,
      reasoningTokens: measurement.reasoningTokens ?? null,
      totalTokens: measurement.totalTokens,
      costUsd: measurement.costUsd,
      costProvenance: measurement.costProvenance,
      totalDurationMs: measurement.totalDurationMs,
      loadDurationMs: measurement.loadDurationMs,
      promptEvalDurationMs: measurement.promptEvalDurationMs,
      evalDurationMs: measurement.evalDurationMs,
      source: measurement.source,
      measuredAt: now,
      recordedAt: now,
    };
    this.#store.append(record);
  }
}
