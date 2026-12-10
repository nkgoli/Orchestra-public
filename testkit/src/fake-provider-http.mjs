/** Deterministic fetch double: headers arrive, then the stream waits for cancellation. */
export class FakeStalledProviderHttp {
  started = Promise.withResolvers();
  aborted = Promise.withResolvers();
  cancelled = Promise.withResolvers();
  calls = [];
  /** Choose whether the request stalls before headers or after its first event-stream chunk. */
  constructor(waitForHeaders = false) { this.waitForHeaders = waitForHeaders; }
  /** Record request identity and stall before headers or after one SSE chunk, exposing abort/cancel signals to tests. */
  fetch = async (url, init) => {
    this.calls.push({ url, init });
    init.signal.addEventListener("abort", () => this.aborted.resolve(), { once: true });
    if (this.waitForHeaders) {
      this.started.resolve();
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    }
    const body = new ReadableStream({
      /** Seed one chunk so callers can reach the body-read cancellation boundary. */
      start: controller => controller.enqueue(new TextEncoder().encode("data: first\n\n")),
      /** Resolve the explicit stream-cancellation observation. */
      cancel: () => this.cancelled.resolve(),
    });
    this.started.resolve();
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
}
