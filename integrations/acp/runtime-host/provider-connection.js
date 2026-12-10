/**
 * FR-RUNTIME-003/008: retain an observed reconnect without retaining its prose.
 * Called at the pinned ACPX status-normalization boundary, before `_meta` is
 * discarded. This is presentation only: it cannot retry or settle a turn.
 */
export function providerConnectionEvent(tag, payload) {
  if (tag !== "session_info_update") return undefined;
  const error = payload?._meta?.codex?.error;
  if (!isRecord(error) || error.willRetry !== true) return undefined;
  const info = error.codexErrorInfo;
  const category = typeof info === "string"
    ? info
    : isRecord(info) && Object.keys(info).length === 1
      ? Object.keys(info)[0]
      : undefined;
  // Neither provider messages nor arbitrary object keys cross this boundary.
  const reasonCode = category === "responseStreamDisconnected"
    ? "PROVIDER_STREAM_DISCONNECTED"
    : category === "httpConnectionFailed"
      ? "PROVIDER_CONNECTION_FAILED"
      : "PROVIDER_RETRYING";
  return { type: "provider_connection", status: "retrying", reasonCode };
}

/** Require structured metadata before interpreting a provider reconnection notice. */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
