/** Expose explicit technical exchanges and inbox reads through the Task bridge without inserting automatic checkpoints before other tools. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

import { createHash } from "node:crypto";

/** Send an authenticated exchange request with an input-derived identity, or an empty body for inbox reads. */
export async function technicalCollaborationRequest(operation, input = {}, options = {}) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("TECHNICAL_COLLABORATION_UNAVAILABLE");
  const body = operation === "inbox" ? {} : operation === "helpers" ? input : { ...input,
    idempotencyKey: `technical-${createHash("sha256").update(JSON.stringify([operation,
      Object.keys(input).sort().map((key) => [key, input[key]])])).digest("hex").slice(0, 40)}` };
  const path = operation === "helpers" ? "/agent/v1/task/helpers" : `/agent/v1/technical-collaboration/${operation}`;
  const response = await (options.fetchImpl ?? fetch)(new URL(path, base), {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(/^[A-Z][A-Z0-9_]{0,127}$/u.test(error.code ?? "")
      ? error.code : "TECHNICAL_COLLABORATION_REQUEST_FAILED");
  }
  return response.json();
}

/** Wrap collaboration receipts or bounded failure guidance in MCP text results. */
export async function technicalCollaborationToolResult(operation, input, options) {
  try {
    const result = await technicalCollaborationRequest(operation, input, options);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    if (operation === "helpers") {
      const code = /^[A-Z][A-Z0-9_]{0,127}$/u.test(error?.message ?? "") ? error.message : "TASK_HELPER_UNAVAILABLE";
      return { isError: true, content: [{ type: "text", text: code + ". Continue independently. A lost start reply can be checked with collect using the same key." }] };
    }
    return collaborationFailure(error);
  }
}

/** Notices are read explicitly; inbox delivery never gates unrelated tools or result persistence. */
export function withCollaborationCheckpoint(_name, callback, _options) {
  return callback;
}

/** Report an exchange failure with Manager-directed recovery guidance without inventing a peer operation. */
function collaborationFailure(error) {
  const code = /^[A-Z][A-Z0-9_]{0,127}$/u.test(error?.message ?? "")
    ? error.message : "TECHNICAL_COLLABORATION_UNAVAILABLE";
  return { isError: true, content: [{ type: "text",
    text: `${code}. @agent: Technical collaboration could not complete. Check the project's Resume state, current Task assignments and collaboration grant; choose recovery or clarify the contract. Use notify_question to report the failure when no exchange was created. Do not delegate or restart agents yourself.` }] };
}
