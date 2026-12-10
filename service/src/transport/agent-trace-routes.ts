/** NFR-SUP-001, PM-124/125: bounded, read-only trace evidence for an active agent. */
import type { FastifyInstance } from "fastify";
import type { DiagnosticQuery, DiagnosticTraceQueryPort, NormalizedDiagnosticRecord } from "../ports/index.js";

const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;
const SELECTORS = ["diagnosticId", "requestId", "traceId", "workItemId", "attemptId"] as const;
const HALF_WINDOW = 15 * 60_000;
const MAX_WINDOW = 60 * 60_000;
const PAGE_BYTES = 20 * 1024;

export interface AgentTraceRouteDependencies {
  readonly reader: DiagnosticTraceQueryPort;
  readonly now: () => string;
  readonly authorize: (subjectId: string) => Promise<{
    readonly projectId: string;
    readonly validate: () => Promise<void>;
  }>;
}

/** Return one stable query error without echoing caller-supplied diagnostic filters. */
function invalid(): Error {
  return Object.assign(new Error("AGENT_TRACE_QUERY_INVALID"), { statusCode: 400, orchestraReasonCode: "AGENT_TRACE_QUERY_INVALID" });
}

/** Accept at most one trace selector with bounded cursor/page syntax; reject unsupported fields before querying. */
function parse(value: unknown): DiagnosticQuery {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const body = value as Record<string, unknown>;
  const allowed = [...SELECTORS, "from", "to", "limit", "cursor"];
  if (Object.keys(body).some(key => !allowed.includes(key)) ||
      SELECTORS.filter(key => body[key] !== undefined).length > 1) throw invalid();
  for (const key of SELECTORS) if (body[key] !== undefined && (typeof body[key] !== "string" || !ID.test(body[key]))) throw invalid();
  for (const key of ["from", "to"]) {
    if (body[key] !== undefined && (typeof body[key] !== "string" || !/^\d{4}-\d\d-\d\dT/u.test(body[key]) ||
        !Number.isFinite(Date.parse(body[key])))) throw invalid();
  }
  if (body["limit"] !== undefined && (!Number.isSafeInteger(body["limit"]) || Number(body["limit"]) < 1 || Number(body["limit"]) > 50)) throw invalid();
  if (body["cursor"] !== undefined && (typeof body["cursor"] !== "string" || !/^\d{1,16}:[A-Za-z][A-Za-z0-9_-]{0,63}:\d{1,8}$/u.test(body["cursor"]))) throw invalid();
  return body as DiagnosticQuery;
}

/** Return evidence fields, never the raw record, source filename, or provider output. */
function compact(record: NormalizedDiagnosticRecord) {
  const result: Record<string, unknown> = { observedAt: record.observedAt, diagnosticId: record.diagnosticId, component: record.component };
  for (const key of ["code", "severity", "reasonCode", "stage", "outcome", "retryable", "durationMs",
    "statusCode", "traceId", "correlationId", "requestId", "workItemId", "assignmentGeneration", "attemptId", "runtimeSessionId", "runtimeTurnId",
    "instanceId", "subsystem", "buildId", "routeId", "method", "recommendedActionCode"]) {
    const value = record.fields[key];
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) result[key] = value;
  }
  if (record.fields["counters"] !== null && typeof record.fields["counters"] === "object" &&
      !Array.isArray(record.fields["counters"])) result["counters"] = record.fields["counters"];
  return result;
}

/** Authorize the active agent, scope evidence to its project and revalidate authority after reads before returning compact records. */
export function registerAgentTraceRoutes(server: FastifyInstance, dependencies: AgentTraceRouteDependencies): void {
  server.post("/agent/v1/diagnostics/read_trace", { bodyLimit: 4096 }, async request => {
    if (request.orchestraAuth.method !== "agentAttempt" && request.orchestraAuth.method !== "agentRead")
      throw Object.assign(new Error("AGENT_TRACE_AUTHORITY_REQUIRED"), { statusCode: 403, orchestraReasonCode: "AGENT_TRACE_AUTHORITY_REQUIRED" });
    const authority = await dependencies.authorize(request.orchestraAuth.subjectId);
    const query = parse(request.body);
    let center = Date.parse(dependencies.now());
    if (query.diagnosticId !== undefined) {
      const anchor = await dependencies.reader.query({ projectId: authority.projectId, diagnosticId: query.diagnosticId, limit: 1 });
      await authority.validate();
      if (anchor.status === "unavailable" || !anchor.records.length)
        return { status: "unavailable", reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE" };
      center = Date.parse(anchor.records[0]!.observedAt);
    }
    const from = query.from === undefined ? query.to === undefined ? center - HALF_WINDOW : Date.parse(query.to) - HALF_WINDOW * 2 : Date.parse(query.from);
    const to = query.to === undefined ? query.from === undefined ? center + (query.diagnosticId === undefined ? 0 : HALF_WINDOW) : from + HALF_WINDOW * 2 : Date.parse(query.to);
    if (from > to || to - from > MAX_WINDOW) throw invalid();
    const window = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
    const outcome = await dependencies.reader.query({ ...query, ...window, projectId: authority.projectId, includeRelated: true, limit: query.limit ?? 20 });
    // Revalidate after I/O so a replaced Manager or fenced Task never receives late evidence.
    await authority.validate();
    if (outcome.status === "unavailable") return outcome;
    const records: Record<string, unknown>[] = [];
    let bytes = 0, nextCursor = outcome.nextCursor;
    for (const record of outcome.records) {
      const projected = compact(record);
      bytes += Buffer.byteLength(JSON.stringify(projected), "utf8");
      if (bytes > PAGE_BYTES && records.length > 0) break;
      records.push(projected);
    }
    if (records.length < outcome.records.length) {
      const last = outcome.records[records.length - 1]!;
      nextCursor = `${Date.parse(last.observedAt)}:${last.component}:${last.sequence}`;
    }
    return { status: "ok", projectId: authority.projectId, ...window, records,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      truncated: outcome.truncatedScan || nextCursor !== undefined,
      truncatedScan: outcome.truncatedScan, omittedUnsafeRecords: outcome.omittedUnsafeRecords ?? 0,
      evidence: "Operational evidence only. Missing records do not prove an operation did not happen. Task state and receipts remain authoritative." };
  });

  /** Assemble one cross-component failure timeline without invoking the failed subsystem. */
  server.post("/agent/v1/diagnostics/investigate_failure", { bodyLimit: 4096 }, async request => {
    if (request.orchestraAuth.method !== "agentAttempt" && request.orchestraAuth.method !== "agentRead")
      throw Object.assign(new Error("AGENT_TRACE_AUTHORITY_REQUIRED"), { statusCode: 403, orchestraReasonCode: "AGENT_TRACE_AUTHORITY_REQUIRED" });
    const authority = await dependencies.authorize(request.orchestraAuth.subjectId);
    const query = parse(request.body);
    const selected = SELECTORS.filter(key => query[key] !== undefined);
    if (selected.length !== 1 || query.workItemId !== undefined || query.attemptId !== undefined ||
        query.from !== undefined || query.to !== undefined) throw invalid();
    const anchor = await dependencies.reader.query({ projectId: authority.projectId,
      ...(query.diagnosticId === undefined ? {} : { diagnosticId: query.diagnosticId }),
      ...(query.requestId === undefined ? {} : { requestId: query.requestId }),
      ...(query.traceId === undefined ? {} : { traceId: query.traceId }), limit: 1 });
    await authority.validate();
    if (anchor.status === "unavailable" || anchor.records.length === 0)
      return { status: "unavailable", reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE" };
    const center = Date.parse(anchor.records[0]!.observedAt);
    const window = { from: new Date(center - HALF_WINDOW).toISOString(),
      to: new Date(center + HALF_WINDOW).toISOString() };
    const outcome = await dependencies.reader.query({ ...query, ...window, projectId: authority.projectId,
      includeRelated: true, limit: query.limit ?? 50 });
    await authority.validate();
    if (outcome.status === "unavailable") return outcome;
    const timeline: Record<string, unknown>[] = [];
    let bytes = 0, nextCursor = outcome.nextCursor;
    for (const record of outcome.records) {
      const projected = compact(record);
      bytes += Buffer.byteLength(JSON.stringify(projected), "utf8");
      if (bytes > PAGE_BYTES && timeline.length > 0) break;
      timeline.push(projected);
    }
    if (timeline.length < outcome.records.length) {
      const last = outcome.records[timeline.length - 1]!;
      nextCursor = `${Date.parse(last.observedAt)}:${last.component}:${last.sequence}`;
    }
    const failure = timeline.find(record => record["outcome"] === "failed" || record["outcome"] === "timedOut" ||
      record["outcome"] === "refused" || record["severity"] === "error");
    const evidenceGaps = [
      ...(outcome.truncatedScan ? ["DIAGNOSTIC_SCAN_TRUNCATED"] : []),
      ...(nextCursor === undefined ? [] : ["MORE_RECORDS_AVAILABLE"]),
      ...(outcome.omittedUnsafeRecords ? ["UNSAFE_RECORDS_OMITTED"] : []),
      ...(timeline.some(record => record["traceId"] !== undefined || record["correlationId"] !== undefined ||
        record["requestId"] !== undefined) ? [] : ["CAUSAL_LINK_UNAVAILABLE"]),
    ];
    return { status: "ok", projectId: authority.projectId, ...window,
      anchor: compact(anchor.records[0]!), timeline,
      ...(failure === undefined ? {} : { firstObservedFailure: failure }),
      evidenceGaps, ...(nextCursor === undefined ? {} : { nextCursor }),
      evidence: "Observed operational facts only; no root-cause verdict or automatic retry. Missing records do not prove an operation did not happen." };
  });
}
