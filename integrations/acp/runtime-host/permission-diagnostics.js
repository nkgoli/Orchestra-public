/** Preserve a host refusal's known cause. Adapter wording alone cannot identify a decision maker. */
import { randomUUID } from "node:crypto";
import { emitMcpCallTrace } from "./mcp-call-trace.js";
import { resultTexts } from "./activity-event.js";

export const OPAQUE_PERMISSION_REFUSAL = /^(?:User refused permission to run tool|Tool permission was refused by the runtime client)\.?(?: For local Git checks use the Orchestra git_inspect tool on the assigned checkout\.)?$/iu;

export function createPermissionDiagnostics(onTrace) {
  const decisions = new Map();
  const key = (sessionId, toolCallId) =>
    typeof sessionId === "string" && typeof toolCallId === "string" &&
    sessionId.length <= 512 && toolCallId.length <= 512 ? JSON.stringify([sessionId, toolCallId]) : undefined;
  const record = (reasonCode, callId = randomUUID(), { durationMs = 0, deadlineMs = 0 } = {}) => {
    const allowed = reasonCode === "ACP_PERMISSION_HUMAN_ALLOWED" || reasonCode === "ACP_PERMISSION_AUTO_ALLOWED";
    const waiting = reasonCode === "ACP_PERMISSION_WAITING_FOR_APPROVAL" || reasonCode === "ACP_PERMISSION_PROMPT_LISTED";
    const expired = reasonCode === "ACP_PERMISSION_EXPIRED" || reasonCode === "ACP_PERMISSION_TURN_DEADLINE";
    emitMcpCallTrace(onTrace, { callId, boundary: "nativePermission", stage: waiting ? "started" : allowed ? "completed" : "stopped",
      outcome: waiting ? "started" : allowed ? "succeeded" : expired ? "timedOut" :
        reasonCode === "ACP_PERMISSION_REQUEST_CANCELLED" ? "cancelled" : "failed",
      reasonCode, delivery: allowed || reasonCode === "ACP_PERMISSION_SOURCE_UNKNOWN" ? "unknown" : "notDispatched",
      durationMs, deadlineMs });
    return { reasonCode };
  };
  return {
    waiting(callId, timing) {
      record("ACP_PERMISSION_WAITING_FOR_APPROVAL", callId, timing);
    },
    listed(callId, timing) {
      record("ACP_PERMISSION_PROMPT_LISTED", callId, timing);
    },
    allowed(permission) {
      record(permission.reasonCode, permission.callId, permission);
    },
    refuse(request, reasonCode, permission) {
      const lookup = key(request.sessionId, request.raw?.toolCall?.toolCallId);
      const refusal = record(reasonCode, permission?.callId, permission);
      if (lookup === undefined) return;
      decisions.set(lookup, refusal);
      if (decisions.size > 256) decisions.delete(decisions.keys().next().value);
    },
    observe(event, sessionId) {
      if (event?.type !== "tool_call" || !["failed", "error", "completed"].includes(event.status)) return;
      const lookup = key(sessionId, event.toolCallId);
      const refusal = decisions.get(lookup);
      decisions.delete(lookup);
      if (event.status === "completed") return;
      if (refusal !== undefined) return refusal;
      if (resultTexts(event).some(value => OPAQUE_PERMISSION_REFUSAL.test(value.trim()))) return record("ACP_PERMISSION_SOURCE_UNKNOWN");
    },
  };
}
