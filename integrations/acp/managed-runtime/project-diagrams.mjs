/** ADR-315: read the project's diagrams through the current session's authenticated bridge, so a Task that cites Diagrams/<name> can open it. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

/** List the project's diagrams, or read one, with current project authorization. */
export async function projectDiagramReadToolResult(operation, input, options = {}) {
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    const body = operation === "list" ? {} : { name: input.name, ...(input.revision === undefined ? {} : { revision: input.revision }) };
    const response = await (options.fetchImpl ?? fetch)(new URL(`/agent/v1/diagrams/${operation}`, base), {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    if (!response.ok) throw new Error(await responseFailure(response));
    return { content: [{ type: "text", text: JSON.stringify(await response.json()) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { isError: true, content: [{ type: "text", text: /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : "PROJECT_DIAGRAM_READ_FAILED" }] };
  }
}

/** The service's stable failure code, or the HTTP status when the body names none. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    if (typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) return payload.code;
  } catch {
    // Stable HTTP status remains sufficient.
  }
  return `PROJECT_DIAGRAM_HTTP_${response.status}`;
}
