/** Recognize a durable terminal bridge receipt without retaining the submitted report. */
import { createHash } from "node:crypto";

/** Only these admitted Manager commands have a durable effect journal; reads and unknown routes carry no such proof. */
const MANAGER_EFFECT_COMMANDS = new Set(["delegate_work", "respond_to_agent", "retry_work", "repair_work", "accept_work",
  "request_changes", "stop_work", "restart_work", "plan_edit", "plan_propose", "submit_stage", "diagram_write", "diagram_remove",
  "design_write", "design_screen_write", "design_screen_edit", "design_remove", "design_theme_write", "design_from_template", "ask_human", "forward_to_project"]);

/** Correlate an external tool's exact dispatch without retaining its name, URL, arguments or protocol ID. Not replay authority. */
export function mcpToolRequestIdentity(path, method, requestBytes, binding) {
  if (method !== "POST" || typeof path !== "string" || !path.startsWith("/agent/v1/mcp/") ||
      !binding || typeof binding !== "object" || Array.isArray(binding) || Object.keys(binding).length !== 5 ||
      ["tenantId", "projectId", "taskId", "attemptId", "workReceiptId"]
        .some(key => typeof binding[key] !== "string" || !binding[key].length || binding[key].length > 512)) return undefined;
  try {
    const request = JSON.parse(requestBytes.toString("utf8"));
    if (request?.method !== "tools/call" || request.jsonrpc !== "2.0" ||
        !(typeof request.id === "string" || (typeof request.id === "number" && Number.isFinite(request.id)))) return undefined;
    return { kind: "mcpTool", attemptId: binding.attemptId,
      requestIdentityHash: createHash("sha256").update(JSON.stringify([binding, method, path, request.id])).digest("hex"),
      requestDigest: createHash("sha256").update(requestBytes).digest("hex"),
    };
  } catch { return undefined; }
}

/** Identify the exact Manager command and raw bytes before dispatch without retaining its key or arguments. */
export function managerRequestIdentity(path, method, requestBytes, binding) {
  const prefix = "/agent/v1/manager/";
  if (method !== "POST" || typeof path !== "string" || !path.startsWith(prefix) ||
      !MANAGER_EFFECT_COMMANDS.has(path.slice(prefix.length)) || !binding || typeof binding !== "object" || Array.isArray(binding) ||
      Object.keys(binding).length !== 5 || ["tenantId", "projectId", "taskId", "attemptId", "workReceiptId"]
        .some(key => typeof binding[key] !== "string" || !binding[key].length || binding[key].length > 512)) return undefined;
  try {
    const request = JSON.parse(requestBytes.toString("utf8"));
    if (!request || typeof request !== "object" || Array.isArray(request) || typeof request.requestId !== "string" ||
        !request.requestId.trim() || request.requestId.length > 128 || request.requestId.includes("\0")) return undefined;
    return { kind: "managerCommand", attemptId: binding.attemptId,
      requestIdentityHash: createHash("sha256").update(JSON.stringify([binding, method, path, request.requestId])).digest("hex"),
      requestDigest: createHash("sha256").update(requestBytes).digest("hex"),
    };
  } catch { return undefined; }
}

/** Bind one keyed terminal request to its exact attempt and bytes without storing its key or report. */
export function terminalRequestIdentity(path, method, requestBytes, binding) {
  if (path !== "/agent/v1/updates" || method !== "POST" || typeof binding?.attemptId !== "string") return undefined;
  try {
    const request = JSON.parse(requestBytes.toString("utf8"));
    if (!["submission", "blocked"].includes(request.kind) || typeof request.idempotencyKey !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(request.idempotencyKey)) return undefined;
    return { kind: request.kind, attemptId: binding.attemptId,
      requestIdentityHash: createHash("sha256").update(JSON.stringify([binding, method, path, request.idempotencyKey])).digest("hex"),
      requestDigest: createHash("sha256").update(requestBytes).digest("hex"),
    };
  } catch { return undefined; }
}

/** Accept only a matching durable terminal outcome; incomplete work does not end inference. */
export function acceptedTerminalReceipt(path, method, requestBytes, status, responseBytes) {
  if (path !== "/agent/v1/updates" || method !== "POST" || status !== 202) return undefined;
  try {
    const request = JSON.parse(requestBytes.toString("utf8"));
    const receipt = JSON.parse(responseBytes.toString("utf8"));
    if (!["submission", "blocked"].includes(request.kind) || receipt.kind !== request.kind ||
        receipt.outcome === "needsWork" || typeof receipt.eventRef !== "string" ||
        typeof receipt.attemptId !== "string") return undefined;
    return { kind: request.kind, attemptId: receipt.attemptId };
  } catch { return undefined; }
}
