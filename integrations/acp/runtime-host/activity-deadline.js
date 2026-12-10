/** A deadline must settle a waiter even when its producer ignores cancellation. */
export class ActivityDeadline {
  #timer;
  #settled = false;
  #reject;
  #revision = 0;
  #paused = false;
  #reading = false;
  #readAgain = false;
  #needsBaseline = true;
  #lastSample;
  constructor({ timeoutMs, code, expired = () => {}, now = Date.now,
    schedule = setTimeout, unschedule = clearTimeout, signal, readNow, clockUnavailable = () => {} }) {
    Object.assign(this, { timeoutMs, code, expired, now, schedule, unschedule, signal, readNow, clockUnavailable });
    this.failure = new Promise((_, reject) => { this.#reject = reject; });
    this.failure.catch(() => {});
    this.aborted = () => this.#fail(signal.reason ?? Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }));
    signal?.addEventListener("abort", this.aborted, { once: true });
    if (signal?.aborted) this.aborted();
    else this.progress();
  }
  /** Call only for actual model activity, never a heartbeat or unrelated tool. */
  progress() {
    if (this.#settled) return;
    this.unschedule(this.#timer);
    this.#paused = false;
    this.#revision += 1;
    if (this.readNow !== undefined) {
      this.#needsBaseline = true;
      this.#readAwake();
      return;
    }
    this.due = this.now() + this.timeoutMs;
    const check = () => {
      if (this.#settled) return;
      const left = this.due - this.now();
      if (left > 0) { this.#timer = this.schedule(check, Math.min(left, 2_147_483_647)); return; }
      const error = Object.assign(new Error(this.code), { code: this.code });
      this.#fail(error);
      this.expired(error);
    };
    this.#timer = this.schedule(check, Math.min(this.timeoutMs, 2_147_483_647));
  }
  /** Promise.race observes late rejections without awaiting an uncooperative producer. */
  wait(promise) { return Promise.race([promise, this.failure]); }
  pause() {
    if (this.#settled) return;
    this.#paused = true;
    this.#revision += 1;
    this.unschedule(this.#timer);
  }
  /** Only a fresh native awake-time sample may expire model inactivity. A late
   * callback is not proof of sleep; actual awake scheduling stalls still count. */
  #readAwake() {
    if (this.#settled || this.#paused) return;
    if (this.#reading) { this.#readAgain = true; return; }
    this.#reading = true;
    this.#readAgain = false;
    const revision = this.#revision;
    void Promise.resolve().then(() => this.readNow()).then(sample => {
      if (this.#settled || this.#paused) return;
      if (revision !== this.#revision) { this.#readAgain = true; return; }
      if (!Number.isSafeInteger(sample) || sample < 0 || !Number.isSafeInteger(sample + this.timeoutMs) ||
          this.#lastSample !== undefined && sample < this.#lastSample) throw new Error("MODEL_CLOCK_INVALID");
      this.#lastSample = sample;
      if (this.#needsBaseline) {
        this.due = sample + this.timeoutMs;
        this.#needsBaseline = false;
      }
      const left = this.due - sample;
      if (left > 0) { this.#scheduleAwake(left); return; }
      const error = Object.assign(new Error(this.code), { code: this.code });
      this.#fail(error);
      this.expired(error);
    }).catch(() => {
      if (this.#settled || this.#paused) return;
      if (revision !== this.#revision) { this.#readAgain = true; return; }
      // An unavailable clock is not evidence of model silence. Retain the
      // existing awake deadline and retry the observation, never wall time.
      try { this.clockUnavailable(); } catch { /* Observation cannot stop work. */ }
      this.#scheduleAwake(Math.min(1_000, this.timeoutMs));
    }).finally(() => {
      this.#reading = false;
      if (this.#readAgain && !this.#settled && !this.#paused) this.#readAwake();
    });
  }
  /** Timers schedule observations; their lateness never determines elapsed awake time. */
  #scheduleAwake(milliseconds) {
    this.unschedule(this.#timer);
    this.#timer = this.schedule(() => this.#readAwake(), Math.min(milliseconds, 2_147_483_647));
  }
  #fail(error) {
    if (this.#settled) return;
    this.#settled = true;
    this.unschedule(this.#timer);
    this.signal?.removeEventListener("abort", this.aborted);
    this.#reject(error);
  }
  dispose() {
    this.#settled = true;
    this.unschedule(this.#timer);
    this.signal?.removeEventListener("abort", this.aborted);
  }
}

/** Parse only bounded SSE records. Blank lines/comments never extend a model
 * deadline. No prompt or model text is retained after observing its envelope. */
export class ModelStreamActivity {
  #text = "";
  #decoder = new TextDecoder();
  observe(chunk, streaming = true) {
    this.#text += this.#decoder.decode(chunk, { stream: true });
    if (!streaming) {
      if (this.#text.length > 256 * 1024) this.#text = "";
      return { progress: chunk.length > 0, finished: false, failed: false };
    }
    let progress = false, finished = false, failed = false;
    for (;;) {
      const end = this.#text.indexOf("\n");
      if (end < 0) break;
      const line = this.#text.slice(0, end).replace(/\r$/u, "");
      this.#text = this.#text.slice(end + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { finished = true; continue; }
      try {
        const value = JSON.parse(data);
        if (value?.error != null || value?.type === "error") failed = true;
        if (Array.isArray(value?.choices) && value.choices.some(choice =>
          choice?.finish_reason != null || typeof choice?.delta?.content === "string" && choice.delta.content.length > 0 ||
          typeof choice?.delta?.reasoning_content === "string" && choice.delta.reasoning_content.length > 0 ||
          typeof choice?.delta?.reasoning === "string" && choice.delta.reasoning.length > 0 ||
          Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length > 0)) progress = true;
      } catch { /* Partial or malformed records are not activity. */ }
    }
    if (this.#text.length > 256 * 1024) this.#text = "";
    return { progress, finished, failed };
  }
  /** A successful HTTP status can still carry a provider error envelope. */
  finish() {
    try { const value = JSON.parse(this.#text); return value?.error != null || value?.type === "error"; }
    catch { return false; }
    finally { this.#text = ""; }
  }
}
