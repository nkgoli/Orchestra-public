/** FR-COST-003/REQ-1: SQLite-backed provider usage telemetry. The table is additive via CREATE TABLE IF NOT EXISTS, matching the cockpit cache migration pattern; no destructive migration is required. */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { CACHE_READ_BUDGET_WEIGHT, USAGE_PROVIDERS, type UsageTelemetryRecord } from "../../domain/index.js";
import type { UsageTelemetryStorePort } from "../../ports/index.js";
import {
  closeDatabase,
  openHardenedDatabase,
  runWithBusyRetry,
} from "../event-store/append.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_telemetry (
  id                     TEXT PRIMARY KEY,
  tenant_id              TEXT NOT NULL,
  project_id             TEXT NOT NULL,
  task_id                TEXT,
  attempt_id             TEXT,
  provider               TEXT NOT NULL,
  model                  TEXT NOT NULL,
  input_tokens           INTEGER,
  output_tokens          INTEGER,
  cache_read_tokens      INTEGER,
  total_tokens           INTEGER,
  cost_usd               TEXT,
  cost_provenance        TEXT NOT NULL,
  total_duration_ms      INTEGER,
  load_duration_ms       INTEGER,
  prompt_eval_duration_ms INTEGER,
  eval_duration_ms       INTEGER,
  source                 TEXT NOT NULL,
  measured_at            TEXT NOT NULL,
  recorded_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_telemetry_project_time
ON usage_telemetry (tenant_id, project_id, measured_at);
`;

/** ADR-256: columns added after the first release; each is created only when absent. */
const ADDITIVE_COLUMNS = [
  ["turn_id", "TEXT"],
  ["cache_write_tokens", "INTEGER"],
  ["reasoning_tokens", "INTEGER"],
] as const;

/** Add missing ADR-256 columns and the per-Task index without touching existing rows. */
function migrate(db: DatabaseSync): void {
  const present = new Set(
    (db.prepare("PRAGMA table_info(usage_telemetry)").all() as Array<{ name?: unknown }>).map((column) => column.name),
  );
  for (const [name, type] of ADDITIVE_COLUMNS) {
    if (!present.has(name)) db.exec(`ALTER TABLE usage_telemetry ADD COLUMN ${name} ${type}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS usage_telemetry_project_task ON usage_telemetry (tenant_id, project_id, task_id, measured_at)");
  // Keep a single row per project. AFTER INSERT counts a retained observation once, in the very same
  // transaction, including concurrent attempts. First opt-in snapshots the totals, so older installations
  // need no history scan or backfill. Rounding follows weightedUsageTokens per observation.
  db.exec(`CREATE TABLE IF NOT EXISTS project_budget_totals (
      tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, tokens INTEGER NOT NULL,
      micro_usd INTEGER NOT NULL, unpriced INTEGER NOT NULL, PRIMARY KEY (tenant_id, project_id)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS project_budget_usage_v1 AFTER INSERT ON usage_telemetry
    BEGIN
      INSERT INTO project_budget_totals (tenant_id, project_id, tokens, micro_usd, unpriced)
      VALUES (NEW.tenant_id, NEW.project_id,
        COALESCE(NEW.input_tokens, 0) + COALESCE(NEW.output_tokens, 0) + COALESCE(NEW.cache_write_tokens, 0)
          + CAST((COALESCE(NEW.cache_read_tokens, 0) + ${1 / CACHE_READ_BUDGET_WEIGHT - 1}) / ${1 / CACHE_READ_BUDGET_WEIGHT} AS INTEGER),
        CAST(round(max(0, COALESCE(NEW.cost_usd, 0) * 1000000)) AS INTEGER), NEW.cost_usd IS NULL)
      ON CONFLICT(tenant_id, project_id) DO UPDATE SET
        tokens = tokens + excluded.tokens, micro_usd = micro_usd + excluded.micro_usd,
        unpriced = unpriced + excluded.unpriced;
    END;`);
}

/** Durable append-only usage telemetry behind the read-only dashboard projection. */
export class SqliteUsageTelemetryStore implements UsageTelemetryStorePort {
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #read: StatementSync;
  readonly #readSince: StatementSync;
  readonly #readTask: StatementSync;
  readonly #deleteProject: StatementSync;

  /** Open the hardened telemetry schema and prepare append/read statements once. */
  constructor(dbPath: string) {
    this.#db = openHardenedDatabase(dbPath, SCHEMA);
    migrate(this.#db);
    this.#insert = this.#db.prepare(`
      INSERT INTO usage_telemetry (
        id, tenant_id, project_id, task_id, attempt_id, provider, model,
        input_tokens, output_tokens, cache_read_tokens, total_tokens,
        cost_usd, cost_provenance, total_duration_ms, load_duration_ms,
        prompt_eval_duration_ms, eval_duration_ms, source, measured_at, recorded_at,
        turn_id, cache_write_tokens, reasoning_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING
    `);
    this.#readTask = this.#db.prepare(`
      SELECT * FROM usage_telemetry
      WHERE tenant_id = ? AND project_id = ? AND task_id = ?
      ORDER BY measured_at ASC, id ASC
    `);
    this.#read = this.#db.prepare(`
      SELECT * FROM usage_telemetry
      WHERE tenant_id = ? AND project_id = ?
      ORDER BY measured_at ASC, id ASC
    `);
    this.#readSince = this.#db.prepare(`
      SELECT * FROM usage_telemetry
      WHERE tenant_id = ? AND project_id = ? AND measured_at >= ?
      ORDER BY measured_at ASC, id ASC
    `);
    this.#deleteProject = this.#db.prepare(`
      DELETE FROM usage_telemetry WHERE tenant_id = ? AND project_id = ?
    `);
  }

  /** Append one validated measurement; a repeated id is a no-op. */
  append(record: UsageTelemetryRecord): void {
    validate(record);
    runWithBusyRetry(() =>
      this.#insert.run(
        record.id,
        record.tenantId,
        record.projectId,
        record.taskId,
        record.attemptId,
        record.provider,
        record.model,
        record.inputTokens,
        record.outputTokens,
        record.cacheReadTokens,
        record.totalTokens,
        record.costUsd,
        record.costProvenance,
        record.totalDurationMs,
        record.loadDurationMs,
        record.promptEvalDurationMs,
        record.evalDurationMs,
        record.source,
        record.measuredAt,
        record.recordedAt,
        record.turnId ?? null,
        record.cacheWriteTokens ?? null,
        record.reasoningTokens ?? null,
      ),
    );
  }

  /** Read every measurement attributed to one Task, oldest first (ADR-256). */
  readTask(request: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly taskId: string;
  }): Promise<readonly UsageTelemetryRecord[]> {
    validateId(request.tenantId);
    validateId(request.projectId);
    validateId(request.taskId);
    return Promise.resolve(this.#readTask.all(request.tenantId, request.projectId, request.taskId).map(rowToRecord));
  }

  /** Read this project's measurements, optionally bounded to a lower measured-at time. */
  read(request: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly since?: string;
  }): Promise<readonly UsageTelemetryRecord[]> {
    validateId(request.tenantId);
    validateId(request.projectId);
    const rows =
      request.since === undefined
        ? this.#read.all(request.tenantId, request.projectId)
        : this.#readSince.all(request.tenantId, request.projectId, request.since);
    return Promise.resolve(rows.map(rowToRecord));
  }

  /** Read the post-installation accounting position without loading attempt histories or grouping by owner. */
  projectSpend(tenantId: string, projectId: string) {
    validateId(tenantId);
    validateId(projectId);
    const row = this.#db.prepare("SELECT tokens, micro_usd AS microUsd, unpriced FROM project_budget_totals WHERE tenant_id = ? AND project_id = ?")
      .get(tenantId, projectId);
    return { tokens: Number(row?.tokens ?? 0), microUsd: Number(row?.microUsd ?? 0), unpriced: Number(row?.unpriced ?? 0) };
  }

  /** Remove all measurements for a deleted project. */
  deleteProject(tenantId: string, projectId: string): void {
    validateId(tenantId);
    validateId(projectId);
    this.#deleteProject.run(tenantId, projectId);
    this.#db.prepare("DELETE FROM project_budget_totals WHERE tenant_id = ? AND project_id = ?").run(tenantId, projectId);
  }

  /** Release the telemetry database through the shared close routine. */
  close(): void {
    closeDatabase(this.#db);
  }
}

/** Require bounded identifiers, a known provider/provenance/source and parseable timestamps before persisting. */
function validate(record: UsageTelemetryRecord): void {
  validateId(record.id);
  validateId(record.tenantId);
  validateId(record.projectId);
  if (record.taskId !== null) validateId(record.taskId);
  if (record.attemptId !== null) validateId(record.attemptId);
  if (record.turnId !== undefined && record.turnId !== null &&
      !/^[A-Za-z0-9][\x21-\x7e]{0,511}$/u.test(record.turnId)) {
    throw new Error("USAGE_TELEMETRY_TURN_INVALID");
  }
  if (!USAGE_PROVIDERS.includes(record.provider)) {
    throw new Error("USAGE_TELEMETRY_PROVIDER_INVALID");
  }
  if (record.model.length < 1 || record.model.length > 256) {
    throw new Error("USAGE_TELEMETRY_MODEL_INVALID");
  }
  if (
    !["providerReported", "estimated", "unknown", "localZero"].includes(
      record.costProvenance,
    )
  ) {
    throw new Error("USAGE_TELEMETRY_PROVENANCE_INVALID");
  }
  if (!["provider_stream", "provider_final", "estimated"].includes(record.source)) {
    throw new Error("USAGE_TELEMETRY_SOURCE_INVALID");
  }
  if (record.costUsd !== null && !/^-?[0-9]+(\.[0-9]+)?$/u.test(record.costUsd)) {
    throw new Error("USAGE_TELEMETRY_COST_INVALID");
  }
  for (const count of [
    record.inputTokens,
    record.outputTokens,
    record.cacheReadTokens,
    record.cacheWriteTokens ?? null,
    record.reasoningTokens ?? null,
    record.totalTokens,
    record.totalDurationMs,
    record.loadDurationMs,
    record.promptEvalDurationMs,
    record.evalDurationMs,
  ]) {
    if (count !== null && (!Number.isSafeInteger(count) || count < 0)) {
      throw new Error("USAGE_TELEMETRY_COUNT_INVALID");
    }
  }
  if (Number.isNaN(Date.parse(record.measuredAt)) || Number.isNaN(Date.parse(record.recordedAt))) {
    throw new Error("USAGE_TELEMETRY_TIME_INVALID");
  }
}

/** Require bounded opaque identifiers. */
function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) {
    throw new Error("USAGE_TELEMETRY_ID_INVALID");
  }
}

/** Normalize SQLite cells into the domain record, preserving nulls for unknown values. */
function rowToRecord(row: Record<string, unknown>): UsageTelemetryRecord {
  return {
    id: text(row["id"]),
    tenantId: text(row["tenant_id"]),
    projectId: text(row["project_id"]),
    taskId: nullableText(row["task_id"]),
    attemptId: nullableText(row["attempt_id"]),
    turnId: nullableText(row["turn_id"]),
    provider: text(row["provider"]) as UsageTelemetryRecord["provider"],
    model: text(row["model"]),
    inputTokens: nullableInteger(row["input_tokens"]),
    outputTokens: nullableInteger(row["output_tokens"]),
    cacheReadTokens: nullableInteger(row["cache_read_tokens"]),
    cacheWriteTokens: nullableInteger(row["cache_write_tokens"]),
    reasoningTokens: nullableInteger(row["reasoning_tokens"]),
    totalTokens: nullableInteger(row["total_tokens"]),
    costUsd: nullableText(row["cost_usd"]),
    costProvenance: text(row["cost_provenance"]) as UsageTelemetryRecord["costProvenance"],
    totalDurationMs: nullableInteger(row["total_duration_ms"]),
    loadDurationMs: nullableInteger(row["load_duration_ms"]),
    promptEvalDurationMs: nullableInteger(row["prompt_eval_duration_ms"]),
    evalDurationMs: nullableInteger(row["eval_duration_ms"]),
    source: text(row["source"]) as UsageTelemetryRecord["source"],
    measuredAt: text(row["measured_at"]),
    recordedAt: text(row["recorded_at"]),
  };
}

/** Require a text cell. */
function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("USAGE_TELEMETRY_CORRUPT");
  return value;
}

/** Preserve SQL NULL as absence. */
function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

/** Normalize a SQLite integer cell, preserving NULL. */
function nullableInteger(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (
    (typeof value !== "number" && typeof value !== "bigint") ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error("USAGE_TELEMETRY_CORRUPT");
  }
  return Number(value);
}
