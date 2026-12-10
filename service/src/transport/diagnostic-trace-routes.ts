/** Read bounded operational trace projections by identity and filters, never by caller-supplied filesystem paths. */
import type { FastifyInstance } from "fastify";

import type {
  DiagnosticQuery,
  DiagnosticQueryOutcome,
} from "../ports/index.js";

/** Inject diagnostic query and optional recorder health; the route itself has no file access. */
export interface DiagnosticTraceRouteOptions {
  readonly query: (query: DiagnosticQuery) => Promise<DiagnosticQueryOutcome>;
  /**
   * Bounded health for §9. Reported alongside an unavailable record so a reader can tell
   * "this record was never written" from "diagnostics are degraded right now".
   */
  readonly health?: () => { readonly degraded: boolean; readonly droppedRecords: number };
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const SEVERITIES = new Set(["info", "warning", "error"]);
const COMPONENTS = new Set(["desktop", "sidecar"]);

/** Treat empty or non-string query values as absent before applying recognized filter validation. */
function stringParam(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Validate recognized nonempty string filters. Invalid recognized values fail instead of broadening the query; the diagnostic reader owns cursor decoding and scan limits. */
export function parseDiagnosticQuery(
  raw: Record<string, unknown>,
): { readonly ok: true; readonly query: DiagnosticQuery } | {
  readonly ok: false;
  readonly parameter: string;
} {
  const query: Record<string, unknown> = {};

  for (const key of ["diagnosticId", "traceId"] as const) {
    const value = stringParam(raw[key]);
    if (value === undefined) continue;
    if (!SAFE_IDENTIFIER.test(value)) return { ok: false, parameter: key };
    query[key] = value;
  }

  const component = stringParam(raw["component"]);
  if (component !== undefined) {
    if (!COMPONENTS.has(component)) return { ok: false, parameter: "component" };
    query["component"] = component;
  }

  const severity = stringParam(raw["severity"]);
  if (severity !== undefined) {
    if (!SEVERITIES.has(severity)) return { ok: false, parameter: "severity" };
    query["severity"] = severity;
  }

  const code = stringParam(raw["code"]);
  if (code !== undefined) {
    if (!SAFE_CODE.test(code)) return { ok: false, parameter: "code" };
    query["code"] = code;
  }

  for (const key of ["from", "to"] as const) {
    const value = stringParam(raw[key]);
    if (value === undefined) continue;
    if (Number.isNaN(Date.parse(value))) return { ok: false, parameter: key };
    query[key] = value;
  }

  const cursor = stringParam(raw["cursor"]);
  if (cursor !== undefined) query["cursor"] = cursor;

  const limit = stringParam(raw["limit"]);
  if (limit !== undefined) {
    const parsed = Number(limit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, parameter: "limit" };
    }
    query["limit"] = parsed;
  }

  return { ok: true, query: query as DiagnosticQuery };
}

/** Serve records with pagination, truncation and optional degraded-health metadata; absence is an explicit result. */
export function registerDiagnosticTraceRoutes(
  server: FastifyInstance,
  options: DiagnosticTraceRouteOptions,
): void {
  server.get("/diagnostics/trace", async (request, reply) => {
    const parsed = parseDiagnosticQuery(
      (request.query ?? {}) as Record<string, unknown>,
    );
    if (!parsed.ok) {
      return reply.status(400).send({
        code: "DIAGNOSTIC_QUERY_INVALID",
        parameter: parsed.parameter,
      });
    }

    const outcome = await options.query(parsed.query);
    if (outcome.status === "unavailable") {
      // §9: not a 404. The record's absence is itself the answer, and the degraded health
      // code distinguishes "never written" from "diagnostics are currently failing".
      return reply.status(200).send({
        status: "unavailable",
        reasonCode: outcome.reasonCode,
        ...(options.health === undefined ? {} : { health: options.health() }),
      });
    }

    return reply.status(200).send({
      status: "ok",
      records: outcome.records,
      ...(outcome.nextCursor === undefined
        ? {}
        : { nextCursor: outcome.nextCursor }),
      // Disclosed rather than implied complete: a scan that hit its bound, or a plane with
      // dropped records, must not read as a full picture (§5, §9).
      truncatedScan: outcome.truncatedScan,
      ...(options.health === undefined ? {} : { health: options.health() }),
    });
  });
}
