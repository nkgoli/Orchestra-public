/** FR-RUNTIME-005/009, NFR-SEC-001: select closed request-rejection facts without exposing provider prose. */

const MAX_REJECTION_BYTES = 8 * 1024;
const REJECTION_DEADLINE_MS = 1000;

// Reviewed vocabulary: https://developers.reflection.ai/errors (HTTP 400).
const REASONS = new Map([
  ["invalid_json", "The provider rejected invalid request JSON."],
  ["invalid_type", "The provider rejected a request field's type."],
  ["missing_required_parameter", "The provider reported a missing required request field."],
  ["invalid_value", "The provider rejected a request field's value or message order."],
  ["context_length_exceeded", "The provider reported that the request exceeds its context window."],
  ["unsupported_value", "The provider rejected an unsupported request value."],
  ["unsupported_parameter", "The provider rejected an unsupported request parameter."],
]);
const PARAMETERS = new Map([
  "model", "messages", "temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort",
  "tools", "tool_choice", "parallel_tool_calls", "response_format", "stream", "stream_options",
  "stream_options.include_usage", "frequency_penalty", "presence_penalty", "n", "logit_bias", "store",
  "modalities", "verbosity", "service_tier", "logprobs", "top_logprobs",
].map(parameter => [parameter, parameter]));
const MESSAGE_FIELDS = new Map([
  ["role", "messages.role"], ["content", "messages.content"], ["reasoning_content", "messages.reasoning_content"],
  ["tool_call_id", "messages.tool_call_id"], ["tool_calls", "messages.tool_calls"],
]);
const TOOL_FIELDS = new Map([
  ["name", "tools.function.name"], ["parameters", "tools.function.parameters"], ["description", "tools.function.description"],
]);

/** Inject only the deadline scheduler for deterministic stalled-reader tests; the production bound is fixed. */
type ScheduleDeadline = (expire: () => void, milliseconds: number) => () => void;

/** Reviewed facts from the bounded envelope, never provider prose or an indexed parameter. */
export interface CustomModelRejection {
  readonly message: string;
  readonly reasoningHistoryInvalid: boolean;
}

/** Preserve the presentation-only helper while structured callers retain exact closed rejection facts. */
export async function customModelRejectionMessage(
  response: Response,
  scheduleDeadline: ScheduleDeadline = scheduleRejectionDeadline,
): Promise<string | undefined> {
  return (await customModelRejection(response, scheduleDeadline))?.message;
}

/** Read only a bounded HTTP 400 JSON envelope; every unknown, unreadable or late body keeps the caller's generic error. */
export async function customModelRejection(
  response: Response,
  scheduleDeadline: ScheduleDeadline = scheduleRejectionDeadline,
): Promise<CustomModelRejection | undefined> {
  if (response.status !== 400 || response.body === null) return undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try { reader = response.body.getReader(); } catch { return undefined; }
  let stopDeadline: (() => void) | undefined;
  let expired = false;
  try {
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return undefined;
    let expire!: () => void;
    const deadline = new Promise<undefined>(resolve => { expire = () => { expired = true; resolve(undefined); cancelReader(reader); }; });
    stopDeadline = scheduleDeadline(expire, REJECTION_DEADLINE_MS);
    const body = await Promise.race([readRejectionBody(reader, () => expired), deadline]);
    return body === undefined ? undefined : rejectionFacts(JSON.parse(body) as unknown);
  } catch { return undefined; }
  finally {
    stopDeadline?.();
    cancelReader(reader);
    // Releasing rejects a pending read; readRejectionBody observes that rejection even after the deadline won.
    try { reader.releaseLock(); } catch { /* A failed release cannot replace the provider's HTTP status. */ }
  }
}

/** One absolute deadline covers all chunks; a slow stream cannot renew its error-reading budget. */
function scheduleRejectionDeadline(expire: () => void, milliseconds: number): () => void {
  const timer = setTimeout(expire, milliseconds);
  return () => clearTimeout(timer);
}

/** A hostile or failing cancellation must never hold up the original HTTP refusal. */
function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader.cancel().catch(() => undefined);
}

/** Count actual bytes before retaining them, decode strictly, and observe errors from a losing deadline race. */
async function readRejectionBody(reader: ReadableStreamDefaultReader<Uint8Array>, expired: () => boolean): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (!expired()) {
      const chunk = await reader.read();
      if (expired()) return undefined;
      if (chunk.done) return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      bytes += chunk.value.byteLength;
      if (bytes > MAX_REJECTION_BYTES) return undefined;
      chunks.push(chunk.value);
    }
  } catch { /* Unknown or interrupted provider bodies disclose no detail. */ }
  return undefined;
}

/** Never interpolate provider strings: every emitted reason and parameter label comes from a fixed map. */
function rejectionFacts(value: unknown): CustomModelRejection | undefined {
  if (!record(value) || !record(value["error"])) return undefined;
  const error = value["error"];
  if (error["type"] !== undefined && error["type"] !== null && error["type"] !== "invalid_request_error") return undefined;
  const code = error["code"];
  const reason = typeof code === "string" ? REASONS.get(code) : undefined;
  if (code !== undefined && code !== null && reason === undefined) return undefined;
  if (reason === undefined && error["type"] !== "invalid_request_error") return undefined;
  const parameter = parameterLabel(error["param"]);
  return {
    message: (reason ?? "The provider rejected the request as invalid.") + (parameter === undefined ? "" : ` Field: ${parameter}.`),
    reasoningHistoryInvalid: code === "missing_required_parameter" && parameter === "messages.reasoning_content",
  };
}

/** Collapse only two bounded, reviewed indexed grammars to constant field classes; never retain an index or arbitrary suffix. */
function parameterLabel(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 128) return undefined;
  const exact = PARAMETERS.get(value);
  if (exact !== undefined) return exact;
  if (value === "messages.reasoning_content") return value;
  const message = /^messages\[(?:0|[1-9][0-9]{0,5})\]\.(role|content|reasoning_content|tool_call_id|tool_calls)$/u.exec(value);
  if (message !== null) return MESSAGE_FIELDS.get(message[1]!);
  const tool = /^tools\[(?:0|[1-9][0-9]{0,5})\]\.function\.(name|parameters|description)$/u.exec(value);
  return tool === null ? undefined : TOOL_FIELDS.get(tool[1]!);
}

/** Accept structured envelopes only, never arrays or scalar provider errors. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
