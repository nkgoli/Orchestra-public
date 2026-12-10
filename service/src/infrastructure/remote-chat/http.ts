/** ADR-345: bounded HTTP bodies and fixed-origin fetches for the desktop bridge; credentials never follow redirects. */
export type RemoteChatFetch = (url: URL, init: RequestInit) => Promise<Response>;

/** Reject credentials, paths and non-loopback cleartext before retaining a configured origin. */
export function remoteGatewayOrigin(value: string, allowInsecureLoopback = false): URL {
  const url = new URL(value);
  const local = url.hostname === "127.0.0.1";
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(allowInsecureLoopback && local && url.protocol === "http:"))) {
    throw new Error("REMOTE_CHAT_GATEWAY_ORIGIN_INVALID");
  }
  return url;
}

/** The bridge cannot receive a local network destination from the gateway or browser. */
export function localChatOrigin(port: number): URL {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("REMOTE_CHAT_LOCAL_PORT_INVALID");
  return new URL(`http://127.0.0.1:${port}/`);
}

/** Validate an in-memory bearer/session credential without putting its bytes in an error. */
export function privateCredential(value: string): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 4096 || /[\r\n\0]/u.test(value)) {
    throw new Error("REMOTE_CHAT_CREDENTIAL_INVALID");
  }
  return value;
}

/** Bound bytes during streaming, before JSON parsing or allocation of the full response body. */
export async function remoteJson(response: Response, maximumBytes = 2 * 1024 * 1024): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^[0-9]+$/u.test(declared) || Number(declared) > maximumBytes)) {
    await response.body?.cancel();
    throw new Error("REMOTE_CHAT_RESPONSE_TOO_LARGE");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("REMOTE_CHAT_RESPONSE_INVALID");
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maximumBytes) throw new Error("REMOTE_CHAT_RESPONSE_TOO_LARGE");
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new Error("REMOTE_CHAT_RESPONSE_INVALID");
  } finally {
    reader.releaseLock();
  }
}

/** Produce bounded remote refusals without exception messages, credentials, paths or user content. */
export function remoteFailure(status: number, code: string): { status: number; body: { code: string } } {
  return { status, body: { code } };
}

/** Require a JSON object before any field or route is selected. */
export function remoteObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("REMOTE_CHAT_REQUEST_INVALID");
  return value as Record<string, unknown>;
}

/** Prevent caller-controlled selectors from widening a declared operation. */
export function remoteKeys(value: Record<string, unknown>, allowed: readonly string[], required = allowed): void {
  if (Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => value[key] === undefined)) {
    throw new Error("REMOTE_CHAT_REQUEST_INVALID");
  }
}

/** Opaque identifiers are encoded into fixed routes; they never name paths or URLs. */
export function remoteIdentifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) {
    throw new Error("REMOTE_CHAT_REQUEST_INVALID");
  }
  return value;
}

/** Preserve the exact positive version the browser observed. */
export function remoteVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error("REMOTE_CHAT_REQUEST_INVALID");
  return Number(value);
}

/** Bound authored chat and answer text without rewriting it. */
export function remoteText(value: unknown, maximum: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > maximum || value.includes("\0")) {
    throw new Error("REMOTE_CHAT_REQUEST_INVALID");
  }
  return value;
}
