/** Deterministic scriptable fake for the standalone ACP host transport. */
export class FakeAcpRuntimeHostClient {
  #handler;
  #pending = [];
  #waiters = [];
  #ended = false;

  /** Use the supplied request handler and initialize observable call history. */
  constructor(handler) {
    this.#handler = handler;
    this.requests = [];
  }

  requests;

  /** Record detached parameters, invoke the script, and return a detached response. */
  async request(method, params) {
    const call = { method, params: structuredClone(params) };
    this.requests.push(call);
    return structuredClone(await this.#handler(call));
  }

  /** Queue a detached event and wake readers, rejecting emission after closure. */
  emit(event) {
    if (this.#ended) throw new Error("Fake ACP runtime host is closed");
    this.#pending.push(structuredClone(event));
    this.#wake();
  }

  /** Consume queued events, waiting for explicit emissions until closure drains the queue. */
  async *events() {
    for (;;) {
      const event = this.#pending.shift();
      if (event) yield structuredClone(event);
      else if (this.#ended) return;
      else await new Promise((resolve) => this.#waiters.push(resolve));
    }
  }

  /** Mark the stream ended and wake waiting readers; queued events remain drainable. */
  async close() {
    this.#ended = true;
    this.#wake();
  }

  /** Resolve all current event waiters without scheduling timers. */
  #wake() {
    for (const resolve of this.#waiters.splice(0)) resolve();
  }
}
