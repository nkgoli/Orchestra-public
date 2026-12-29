/** Read the exact current Task packet through the attempt-bound bridge without replaying provider history. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

/** ADR-266: read one section of the current Task packet; the default index lists sections and sizes. */
export async function currentTaskContextToolResult(input = {}, options = {}) {
  const query = new URLSearchParams();
  if (input?.section !== undefined) query.set("section", String(input.section));
  if (input?.recordId !== undefined) query.set("recordId", String(input.recordId));
  if (input?.part !== undefined) query.set("part", String(input.part));
  return bridgeReadToolResult(`/agent/v1/task/context${query.size === 0 ? "" : `?${query}`}`,
    "CURRENT_TASK_CONTEXT_READ_FAILED", options);
}

/** ADR-266: list the Task's linked work, or read one linked item by exact ID. */
export async function relatedWorkToolResult(input = {}, options = {}) {
  const query = new URLSearchParams();
  if (input?.workItemId !== undefined) query.set("workItemId", String(input.workItemId));
  return bridgeReadToolResult(`/agent/v1/task/related${query.size === 0 ? "" : `?${query}`}`,
    "RELATED_WORK_READ_FAILED", options);
}

/** Perform one attempt-bound GET, preserving typed authority failures as data. */
async function bridgeReadToolResult(path, failureCode, options) {
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    const response = await (options.fetchImpl ?? fetch)(new URL(path, base), {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    const body = await boundedJson(response);
    if (!response.ok) {
      const code = typedCode(body) ?? `AGENT_BRIDGE_HTTP_${response.status}`;
      if (response.status < 500) {
        return { content: [{ type: "text", text: JSON.stringify({ status: "rejected", code,
          instruction: "Use the currently assigned attempt. Do not create or restart a replacement Task." }) }] };
      }
      throw new Error(code);
    }
    return { content: [{ type: "text", text: JSON.stringify(body) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { isError: true, content: [{ type: "text", text: /^[A-Z][A-Z0-9_]{0,127}$/u.test(message)
      ? message : failureCode }] };
  }
}

/** Decode only bounded JSON; arbitrary HTML or proxy text must not enter the model context. */
async function boundedJson(response) {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > 2_000_000) throw new Error("CURRENT_TASK_CONTEXT_TOO_LARGE");
  try { return JSON.parse(text); } catch { throw new Error("CURRENT_TASK_CONTEXT_INVALID"); }
}

/** Preserve a service-issued stable reason code and hide arbitrary response content. */
function typedCode(value) {
  return typeof value?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(value.code)
    ? value.code : undefined;
}
