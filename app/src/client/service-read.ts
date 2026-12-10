/** Retain a closed timeout category while preserving transport-recovery classification. */
export class ServiceReadTimeout extends Error {
  readonly reasonCode: "COCKPIT_READ_TIMEOUT" | "PROJECT_REGISTRY_READ_TIMEOUT";
  constructor(code: "COCKPIT_TRANSPORT_FAILED" | "PROJECT_REGISTRY_TRANSPORT_FAILED") {
    super(code);
    this.reasonCode = code === "COCKPIT_TRANSPORT_FAILED" ? "COCKPIT_READ_TIMEOUT" : "PROJECT_REGISTRY_READ_TIMEOUT";
  }
}

/** Bound idempotent UI reads, including response bodies; a lost transport must not hold the workspace forever. */
export async function serviceRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  failureCode: "COCKPIT_TRANSPORT_FAILED" | "PROJECT_REGISTRY_TRANSPORT_FAILED",
  parent?: AbortSignal,
  onTimeout?: () => void,
): Promise<T> {
  const controller = new AbortController();
  let rejectRead: (reason: unknown) => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => { rejectRead = reject; });
  /** Reject even when a suspended transport fails to honor cancellation. */
  const cancel = (): void => {
    rejectRead(parent?.reason ?? new DOMException("Aborted", "AbortError"));
    controller.abort();
  };
  parent?.addEventListener("abort", cancel, { once: true });
  // This is a UI transport deadline, never an execution or model-work budget.
  const timer = setTimeout(() => {
    try { onTimeout?.(); } catch { /* Tracing cannot own read completion. */ }
    rejectRead(new ServiceReadTimeout(failureCode));
    controller.abort();
  }, 30_000);
  try {
    if (parent?.aborted) cancel();
    return await Promise.race([
      interrupted,
      parent?.aborted ? interrupted : read(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  }
}

/** Cancel body consumption when a read generation ends, retaining the existing byte bound. */
export async function readResponseBytes(response: Response, maximum: number, failureCode: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (signal?.aborted) cancel();
    signal?.throwIfAborted();
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maximum) {
        cancel();
        throw new Error(failureCode);
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
