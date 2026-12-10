/** SQLite cockpit read cache with project reader grants stored alongside each projection. Replacement commits bytes and grants atomically and refuses stale or conflicting projection versions. */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type {
  CockpitProjectionPort,
  CockpitProjectionRecord,
} from "../../ports/index.js";
import {
  closeDatabase,
  openHardenedDatabase,
  runWithBusyRetry,
} from "../event-store/append.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cockpit_projections (
  tenant_id               TEXT NOT NULL,
  project_id              TEXT NOT NULL,
  version                 INTEGER NOT NULL,
  authorization_generation TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  projection_json         TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id)
);
CREATE TABLE IF NOT EXISTS cockpit_projection_readers (
  tenant_id  TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, subject_id),
  FOREIGN KEY (tenant_id, project_id)
    REFERENCES cockpit_projections(tenant_id, project_id)
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cockpit_reader_recent
ON cockpit_projection_readers (tenant_id, subject_id, project_id);
`;

export interface ReplaceCockpitProjection {
  readonly tenantId: string;
  readonly projectId: string;
  readonly version: number;
  readonly authorizationGeneration: string;
  readonly updatedAt: string;
  readonly projection: unknown;
  readonly authorizedSubjectIds: readonly string[];
}

/**
 * Durable Mode-A read model behind the P2-36 transport port.
 *
 * Reader grants and bytes move in one IMMEDIATE transaction. A stale projector can
 * therefore neither roll visible state back nor briefly expose a new projection under
 * old authorization.
 */
export class SqliteCockpitProjectionStore implements CockpitProjectionPort {
  readonly #db: DatabaseSync;
  // Prepared once, like SqliteEventStore: read() is on the snapshot and SSE-resume path
  // and replace() runs on every projection rebuild, so re-parsing and re-planning the
  // same SQL per call is pure overhead (NFR-PERF-001). read() keeps two variants because
  // its project filter changes the statement, not just a bound value.
  readonly #readAnyProject: StatementSync;
  readonly #readOneProject: StatementSync;
  readonly #readPrior: StatementSync;
  readonly #upsertProjection: StatementSync;
  readonly #deleteReaders: StatementSync;
  readonly #grantReader: StatementSync;
  readonly #deleteProjection: StatementSync;

  /** Open the hardened cache schema and prepare scoped read, replacement and reader-grant statements once. */
  constructor(dbPath: string) {
    this.#db = openHardenedDatabase(dbPath, SCHEMA);

    /** Share the reader-grant join between one-project and most-recent-authorized-project reads. */
    const readSql = (projectClause: string) => `
      SELECT p.version, p.projection_json
      FROM cockpit_projections p
      JOIN cockpit_projection_readers r
        ON r.tenant_id = p.tenant_id AND r.project_id = p.project_id
      WHERE p.tenant_id = ? AND r.subject_id = ?${projectClause}
      ORDER BY p.updated_at DESC, p.project_id ASC
      LIMIT 1
    `;
    this.#readAnyProject = this.#db.prepare(readSql(""));
    this.#readOneProject = this.#db.prepare(readSql(" AND p.project_id = ?"));
    this.#readPrior = this.#db.prepare(`
      SELECT version, projection_json
      FROM cockpit_projections
      WHERE tenant_id = ? AND project_id = ?
    `);
    this.#upsertProjection = this.#db.prepare(`
      INSERT INTO cockpit_projections (
        tenant_id, project_id, version, authorization_generation,
        updated_at, projection_json
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, project_id) DO UPDATE SET
        version = excluded.version,
        authorization_generation = excluded.authorization_generation,
        updated_at = excluded.updated_at,
        projection_json = excluded.projection_json
    `);
    this.#deleteReaders = this.#db.prepare(`
      DELETE FROM cockpit_projection_readers
      WHERE tenant_id = ? AND project_id = ?
    `);
    this.#grantReader = this.#db.prepare(`
      INSERT INTO cockpit_projection_readers
        (tenant_id, project_id, subject_id)
      VALUES (?, ?, ?)
    `);
    this.#deleteProjection = this.#db.prepare(`
      DELETE FROM cockpit_projections
      WHERE tenant_id = ? AND project_id = ?
    `);
  }

  /** Release the cache database through the shared close routine. */
  close(): void {
    closeDatabase(this.#db);
  }

  /** Return only a projection joined to the caller’s reader grant, selecting the most recent authorized project when omitted. */
  read(request: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId?: string;
  }): Promise<CockpitProjectionRecord | undefined> {
    validateId(request.tenantId);
    validateId(request.subjectId);
    if (request.projectId !== undefined) validateId(request.projectId);
    const row =
      request.projectId === undefined
        ? this.#readAnyProject.get(request.tenantId, request.subjectId)
        : this.#readOneProject.get(
            request.tenantId,
            request.subjectId,
            request.projectId,
          );
    if (row === undefined) return Promise.resolve(undefined);
    const version = integer(row["version"]);
    const projection = parseProjection(string(row["projection_json"]));
    return Promise.resolve({ version, projection });
  }

  /** Validate projection/readers, reject version rollback or same-version byte changes, and replace bytes plus grants in one transaction. */
  replace(input: ReplaceCockpitProjection): void {
    validateId(input.tenantId);
    validateId(input.projectId);
    validateId(input.authorizationGeneration);
    if (!Number.isSafeInteger(input.version) || input.version < 1) {
      throw new Error("COCKPIT_PROJECTION_VERSION_INVALID");
    }
    if (
      input.updatedAt.length === 0 ||
      input.updatedAt.length > 64 ||
      Number.isNaN(Date.parse(input.updatedAt))
    ) {
      throw new Error("COCKPIT_PROJECTION_TIME_INVALID");
    }
    if (
      input.authorizedSubjectIds.length === 0 ||
      input.authorizedSubjectIds.length > 10_000
    ) {
      throw new Error("COCKPIT_PROJECTION_READERS_INVALID");
    }
    const readers = [...new Set(input.authorizedSubjectIds)];
    for (const subjectId of readers) validateId(subjectId);
    const projectionJson = serializeProjection(input.projection);

    runWithBusyRetry(() => this.#db.exec("BEGIN IMMEDIATE"));
    try {
      const prior = this.#readPrior.get(input.tenantId, input.projectId);
      if (prior !== undefined) {
        const priorVersion = integer(prior["version"]);
        if (priorVersion > input.version) {
          throw new Error("COCKPIT_PROJECTION_STALE");
        }
        if (
          priorVersion === input.version &&
          string(prior["projection_json"]) !== projectionJson
        ) {
          throw new Error("COCKPIT_PROJECTION_VERSION_CONFLICT");
        }
      }
      this.#upsertProjection
        .run(
          input.tenantId,
          input.projectId,
          input.version,
          input.authorizationGeneration,
          input.updatedAt,
          projectionJson,
        );
      this.#deleteReaders.run(input.tenantId, input.projectId);
      for (const subjectId of readers) {
        this.#grantReader.run(input.tenantId, input.projectId, subjectId);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Delete the tenant/project cache entry and let its foreign key cascade remove reader grants. */
  deleteProject(tenantId: string, projectId: string): void {
    validateId(tenantId);
    validateId(projectId);
    this.#deleteProjection.run(tenantId, projectId);
  }
}

/** Require a JSON object, bound its encoded character length and verify that serialization still decodes as an object. */
function serializeProjection(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("COCKPIT_PROJECTION_INVALID");
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error("COCKPIT_PROJECTION_INVALID");
  }
  if (encoded.length > 4 * 1024 * 1024) {
    throw new Error("COCKPIT_PROJECTION_TOO_LARGE");
  }
  parseProjection(encoded);
  return encoded;
}

/** Reject corrupt cache rows whose JSON is not an object projection. */
function parseProjection(encoded: string): Record<string, unknown> {
  const value: unknown = JSON.parse(encoded);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("COCKPIT_PROJECTION_INVALID");
  }
  return value as Record<string, unknown>;
}

/** Require bounded tenant/project, reader and authorization-generation identifiers. */
function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    throw new Error("COCKPIT_PROJECTION_ID_INVALID");
  }
}

/** Normalize SQLite number/bigint cells only when exactly representable as safe integers. */
function integer(value: unknown): number {
  if (
    (typeof value !== "number" && typeof value !== "bigint") ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error("COCKPIT_PROJECTION_CORRUPT");
  }
  return Number(value);
}

/** Require text cache cells before parsing projection JSON. */
function string(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("COCKPIT_PROJECTION_CORRUPT");
  }
  return value;
}
