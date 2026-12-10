/** Call the exact current Task's credential-isolated image route without exposing image bytes to the model. */
const REASON = /^[A-Z][A-Z0-9_]{0,127}$/u;

/** ADR-327: wait fifteen seconds longer than the service's image timeout, which the person sets (140 seconds by default). */
function imageToolTimeoutMs() {
  try {
    const value = JSON.parse(process.env.ORCHESTRA_RUNTIME_LIMITS ?? "{}").imageToolMs;
    return Number.isSafeInteger(value) && value >= 45_000 && value <= 915_000 ? value : 140_000;
  } catch { return 140_000; }
}

export async function generateImageToolResult(input, options = {}) {
  let submitted = false;
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("IMAGE_BRIDGE_UNAVAILABLE");
    const requestKey = input.requestKey;
    submitted = true;
    const response = await (options.fetchImpl ?? fetch)(new URL("/agent/v1/images/generate", base), {
      method: "POST", redirect: "error", signal: options.signal ?? AbortSignal.timeout(imageToolTimeoutMs()),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json",
        "Idempotency-Key": requestKey },
      body: JSON.stringify({ prompt: input.prompt, requestKey,
        ...(input.aspectRatio === undefined ? {} : { aspectRatio: input.aspectRatio }) }),
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > 4_096) throw new Error("IMAGE_BRIDGE_RESPONSE_INVALID");
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let result;
    try { result = JSON.parse(raw); } catch { throw new Error("IMAGE_BRIDGE_RESPONSE_INVALID"); }
    if (!response.ok) throw new Error(typeof result.code === "string" && REASON.test(result.code)
      ? result.code : `IMAGE_BRIDGE_HTTP_${response.status}`);
    if (typeof result.path !== "string" || !/^generated-images\/image-[0-9a-f-]{36}\.(?:png|jpg|webp)$/u.test(result.path) ||
      typeof result.digest !== "string" || !/^[a-f0-9]{64}$/u.test(result.digest)) throw new Error("IMAGE_BRIDGE_RESPONSE_INVALID");
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    const safe = code === "IMAGE_BRIDGE_RESPONSE_INVALID" || !REASON.test(code) && submitted
      ? "IMAGE_GENERATION_OUTCOME_UNCERTAIN" : REASON.test(code) ? code : "IMAGE_GENERATION_FAILED";
    return { isError: true, content: [{ type: "text", text: safe }] };
  }
}
