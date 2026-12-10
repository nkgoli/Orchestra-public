/** FR-RUNTIME-003/008, ADR-396: preserve Muse's native compaction cards while exposing their lifecycle to Orchestra's watchdog. */

const COMPACTION_STATUSES = Object.freeze({
  pending: "in_progress",
  in_progress: "in_progress",
  completed: "completed",
  failed: "failed",
});

/** Recognize only the pinned adapter's typed compaction provenance; unrelated or malformed lines pass through unchanged. */
export function withMuseCompactionUpdate(line) {
  let message;
  try { message = JSON.parse(line); }
  catch { return line; }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || message.method !== "session/update" ||
      !isRecord(message.params) || typeof message.params.sessionId !== "string" || message.params.sessionId.trim().length === 0) return line;
  const update = message.params.update;
  if (!isRecord(update) || !["tool_call", "tool_call_update"].includes(update.sessionUpdate) ||
      typeof update.toolCallId !== "string" || update.toolCallId.trim().length === 0 ||
      !isRecord(update._meta) || !isRecord(update._meta.contextCompaction) || update._meta.contextCompaction.version !== 1 ||
      typeof update.status !== "string" || !Object.hasOwn(COMPACTION_STATUSES, update.status) ||
      (update.rawInput !== undefined && !isRecord(update.rawInput))) return line;
  // Muse 0.12.1 maps native cancellation to ACP's legal failed status. Keep that
  // observation rather than inferring a different outcome from the card's text.
  const compactionStatus = COMPACTION_STATUSES[update.status];
  return JSON.stringify({ ...message, params: { ...message.params, update: { ...update,
    rawInput: { ...update.rawInput, orchestraRuntimePhase: "compaction", compactionStatus },
  } } });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
