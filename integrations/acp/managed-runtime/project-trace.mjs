/** NFR-SUP-001: read scoped diagnostic evidence without log or human-session access. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";
export async function readTraceToolResult(input, options = {}) {
  return diagnosticToolResult("read_trace", normalizedTraceQuery, input, options);
}

/** Read a bounded causal timeline for an exact failure across ACP, MCP, service and desktop records. */
export async function investigateFailureToolResult(input, options = {}) {
  return diagnosticToolResult("investigate_failure", normalizedInvestigationQuery, input, options);
}

/** Keep auth, timeout, redacted errors and no-retry behavior identical for both diagnostic tools. */
async function diagnosticToolResult(tool, normalize, input, options) {
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    const query = normalize(input);
    const response = await (options.fetchImpl ?? fetch)(new URL(`/agent/v1/diagnostics/${tool}`, base), {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(query), signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    const body = await response.json();
    if (!response.ok) {
      const code = typeof body?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(body.code)
        ? body.code : `AGENT_BRIDGE_HTTP_${response.status}`;
      if (response.status < 500) return typedTraceRejection(code);
      throw new Error(code);
    }
    return { content: [{ type: "text", text: JSON.stringify(body) }] };
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "AGENT_TRACE_QUERY_INVALID") return typedTraceRejection(code);
    return { isError: true, content: [{ type: "text", text: /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : "AGENT_TRACE_READ_FAILED" }] };
  }
}

/** Normalize the MCP convenience range and reject malformed requests before they reach the attempt bridge. */
function normalizedTraceQuery(input) {
  const selectors = ["diagnosticId", "requestId", "traceId", "workItemId", "attemptId"].filter(key => input[key] !== undefined);
  if (selectors.length > 1) throw new Error("AGENT_TRACE_QUERY_INVALID");
  const hasFrom = input.from !== undefined;
  const hasTo = input.to !== undefined;
  if (hasFrom !== hasTo || hasFrom && selectors.length !== 1) throw new Error("AGENT_TRACE_QUERY_INVALID");
  if (hasFrom) {
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;
    const from = Date.parse(input.from);
    const to = Date.parse(input.to);
    if (!iso.test(input.from) || !iso.test(input.to) || !Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      throw new Error("AGENT_TRACE_QUERY_INVALID");
    }
  }
  return { ...input, ...(input.limit === undefined ? {} : { limit: Math.min(input.limit, 50) }) };
}

/** Require an exact failure coordinate; a broad recent scan remains available through read_trace. */
function normalizedInvestigationQuery(input) {
  const query = normalizedTraceQuery(input);
  const selectors = ["diagnosticId", "requestId", "traceId"].filter(key => query[key] !== undefined);
  if (selectors.length !== 1 || query.workItemId !== undefined || query.attemptId !== undefined ||
      query.from !== undefined || query.to !== undefined) throw new Error("AGENT_TRACE_QUERY_INVALID");
  return query;
}

/** Deliver definite query/authority rejection as data so ACP clients do not replay the same read automatically. */
function typedTraceRejection(code) {
  return { content: [{ type: "text", text: JSON.stringify({ status: "rejected", code,
    instruction: code === "AGENT_TRACE_QUERY_INVALID"
      ? "Use one diagnosticId, requestId or traceId for investigate_failure. read_trace accepts at most one selector and a complete ISO-8601 from/to range. Limit is capped at 50."
      : "Refresh current Task authority before issuing another trace read." }) }] };
}
