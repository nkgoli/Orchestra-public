/** Bound old screenshot history in outbound Chat Completions requests. The adapter's
 * own conversation, tool transcripts and saved files remain the sources of evidence. */
import { isUtf8 } from "node:buffer";

const SCREENSHOT_TOOLS = new Set([
  "mcp_bundled_playwright_browser_take_screenshot",
  "mcp_bundled_chrome_devtools_take_screenshot",
  "orchestra_design_screenshot",
]);
const OMITTED = { type: "text", text: "[Earlier tool image omitted from this request.]" };
const MARKER_BYTES = Buffer.byteLength(JSON.stringify(OMITTED));

function inlineImage(part) {
  return part?.type === "image_url" && typeof part.image_url?.url === "string" &&
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,./u.test(part.image_url.url) &&
    Object.keys(part).length === 2 && Object.keys(part.image_url).every(key => key === "url" || key === "detail");
}

// OpenCode emits a run of tool results followed by ONE synthetic user message
// with just their images. An arbitrary user upload after a tool isn't enough.
// Require the native shape, matching result IDs and one image per capture.
function openCodeCaptures(messages, index) {
  const message = messages[index];
  if (Object.keys(message).length !== 2 || !message.content.every(part =>
    inlineImage(part) && Object.keys(part.image_url).length === 1)) return false;
  let start = index - 1;
  while (messages[start]?.role === "tool") start--;
  const assistant = messages[start];
  if (assistant?.role !== "assistant" || !Array.isArray(assistant.tool_calls) ||
      assistant.tool_calls.length !== index - start - 1 || assistant.tool_calls.length !== message.content.length) return false;
  const calls = new Map();
  for (const call of assistant.tool_calls) {
    if (call?.type !== "function" || typeof call.id !== "string" || !call.id || calls.has(call.id)) return false;
    calls.set(call.id, call.function?.name);
  }
  for (let i = start + 1; i < index; i++) {
    const { tool_call_id: id, content } = messages[i];
    const name = calls.get(id);
    if (!calls.delete(id) || Object.keys(messages[i]).length !== 3 || typeof content !== "string") return false;
    if (name === "read" && content === "Image read successfully") continue;
    // A failed capture can be followed by a real user upload. Reject mixed
    // tool groups, error results and messages carrying extra provenance.
    if (!SCREENSHOT_TOOLS.has(name) || !content.trim() ||
        /\b(?:error|failed|cancelled|canceled|denied|aborted)\b/iu.test(content)) return false;
  }
  return true;
}

/**
 * At 75% of the route's byte ceiling, trim oldest tool images toward 50%.
 * Preserve the entire newest image group, typed text and tool-call ordering.
 * Leave malformed, ambiguous or irreducible payloads to the normal size guard.
 * Returns the original Buffer on a no-op. Never log or persist the request.
 */
export function compactProviderMedia(body, limitBytes) {
  const original = { body, removedImages: 0 };
  if (!Buffer.isBuffer(body) || !Number.isSafeInteger(limitBytes) || limitBytes <= 0 ||
      body.length < limitBytes * 0.75 || !body.includes('"image_url"') || !body.includes("data:image/") ||
      !isUtf8(body)) return original;

  let payload;
  try { payload = JSON.parse(body.toString("utf8")); } catch { return original; }
  const messages = payload?.messages;
  if (!Array.isArray(messages)) return original;
  const groups = [];
  for (const [index, message] of messages.entries()) {
    if (!Array.isArray(message?.content) || !message.content.length) continue;
    if ((message.role === "tool" && message.content.some(inlineImage)) ||
        (message.role === "user" && openCodeCaptures(messages, index))) groups.push(index);
  }
  groups.pop();
  let remaining = body.length, removedImages = 0;
  for (const index of groups) {
    if (remaining <= limitBytes / 2) break;
    const message = messages[index];
    if (message.role === "user" && messages[index + 1]?.role !== "assistant") continue;
    // Count only saved URL bytes, conservatively. Serialize the request once,
    // not once per screenshot. The caller checks its exact final byte count.
    message.content = message.content.map(part => {
      if (!inlineImage(part) || part.image_url.url.length <= MARKER_BYTES) return part;
      remaining -= part.image_url.url.length - MARKER_BYTES;
      removedImages++;
      return OMITTED;
    });
  }
  if (!removedImages) return original;
  try {
    const reduced = Buffer.from(JSON.stringify(payload));
    return reduced.length < body.length ? { body: reduced, removedImages } : original;
  } catch { return original; }
}
