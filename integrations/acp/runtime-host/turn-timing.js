/** Partition turn time and retain a separate, optional open-tool breakdown. */
import { ToolActivity } from "./tool-activity.js";

// A single delta proves an observation, not how long the provider was computing.
// Only consecutive samples on the same stream estimate streaming time. A larger
// gap is unknown in full, even when the next sample reports more reasoning.
const MAX_SAMPLE_GAP_MS = 2_000;
const MAX_OPEN_IDS = 1_024;
const readDetails = [
  ["observedFileReads", "repeatedFileReads"],
  ["observedStatusPolls", "repeatedStatusPolls"],
  ["observedImageViews", "repeatedImagePaths"],
];

/** Partition observed elapsed time, independent of watchdogs and provider usage.
 * Only numeric totals and allowlisted groups leave the observer. */
export class TurnTiming {
  #tools = new Set();
  #settled = new Set();
  #activity = new ToolActivity();
  #permissions = new Set();
  #providerRequests = 0;
  #previousStream;
  #firstActivityMs;
  #start;
  #last;
  #counts = { outputMs: 0, reasoningMs: 0, toolWaitMs: 0, permissionWaitMs: 0, quietMs: 0,
    outputEvents: 0, reasoningEvents: 0, tools: 0, permissions: 0 };

  constructor(now) {
    this.now = now;
    this.#start = this.#last = Math.floor(now());
  }

  #advance(stream) {
    const at = Math.max(this.#last, Math.floor(this.now()));
    const elapsed = at - this.#last;
    // A tool prompting for approval remains open. Concurrent tools and
    // overlapping prompts must never multiply elapsed time.
    const bucket = this.#permissions.size ? "permissionWaitMs" : this.#tools.size ? "toolWaitMs"
      : stream && this.#previousStream === stream && elapsed <= MAX_SAMPLE_GAP_MS ? stream : "quietMs";
    this.#counts[bucket] += elapsed;
    // Keep the historical partition intact. Provider latency is a measured
    // subset of quiet time, excluding tools, approvals and streamed tokens.
    if (bucket === "quietMs" && this.#providerRequests > 0) this.#counts.providerWaitMs += elapsed;
    this.#last = at;
    this.#previousStream = stream;
    return at - this.#start;
  }

  /** Measure time until the first response bytes from an admitted upstream
   * request. Overlapping requests count once, and the returned release is idempotent. */
  waitForProvider() {
    this.#advance();
    this.#counts.providerWaitMs ??= 0;
    this.#providerRequests++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#advance();
      this.#providerRequests--;
    };
  }

  observe(event, privateActivity = false) {
    if (!privateActivity && typeof event?.text === "string" && event.text.length > 0 &&
        (event.type === "public_commentary" || event.type === "text_delta" &&
          (event.stream === "output" || event.stream === "thought"))) {
      if (event.type === "text_delta" && event.stream === "thought") {
        const elapsed = this.#advance("reasoningMs");
        this.#firstActivityMs ??= elapsed;
        this.#counts.reasoningEvents++;
      } else {
        const elapsed = this.#advance("outputMs");
        this.#firstActivityMs ??= elapsed;
        this.#counts.firstOutputMs ??= elapsed;
        this.#counts.outputEvents++;
      }
      return;
    }
    if (event?.type !== "tool_call" || typeof event.toolCallId !== "string" ||
        event.toolCallId.length === 0 || event.toolCallId.length > 512) return;
    // Private frames also mirror ordinary ACP tools before commentary filtering.
    // Only the permission pair is missing from the public activity stream.
    const terminal = ["completed", "failed", "error", "cancelled"].includes(event.status);
    if (event.status === "pending") this.#settled.delete(event.toolCallId);
    else if (this.#settled.has(event.toolCallId)) return;
    if (privateActivity && !event.toolCallId.startsWith("permission:")) {
      if (event.status === "pending" || event.status === "in_progress" ||
          (event.status === undefined && this.#tools.has(event.toolCallId))) this.#activity.hint(event.toolCallId, event.timingHint);
      const { observedReads, repeatedReads } = event;
      if (Number.isSafeInteger(observedReads) && Number.isSafeInteger(repeatedReads) &&
          observedReads >= (this.#counts.observedReads ?? 0) && repeatedReads >= (this.#counts.repeatedReads ?? 0) &&
          repeatedReads <= observedReads) {
        Object.assign(this.#counts, { observedReads, repeatedReads });
        // Keep older hosts distinguishable from a turn that truly had no file reads.
        for (const [total, repeats] of readDetails) {
          if (Number.isSafeInteger(event[total]) && Number.isSafeInteger(event[repeats]) &&
              event[total] >= (this.#counts[total] ?? 0) && event[repeats] >= (this.#counts[repeats] ?? 0) &&
              event[repeats] <= event[total]) {
            this.#counts[total] = event[total];
            this.#counts[repeats] = event[repeats];
          }
        }
      }
      // A cancellation or commentary filter can suppress the public terminal.
      // Only close visible calls. A later public mirror must be idempotent.
      if (!terminal || !this.#tools.has(event.toolCallId)) return;
      privateActivity = false;
    }
    const open = privateActivity ? this.#permissions : this.#tools;
    if (["pending", "in_progress"].includes(event.status) && !open.has(event.toolCallId) && open.size < MAX_OPEN_IDS) {
      const elapsed = this.#advance();
      this.#firstActivityMs ??= elapsed;
      this.#activity.observe(event, elapsed, privateActivity, true);
      open.add(event.toolCallId);
      if (privateActivity) this.#counts.permissions++;
      else {
        this.#counts.firstToolMs ??= elapsed;
        this.#counts.tools++;
      }
    } else if (terminal && open.has(event.toolCallId)) {
      if (this.#settled.size >= MAX_OPEN_IDS) this.#settled.delete(this.#settled.values().next().value);
      this.#settled.add(event.toolCallId);
      this.#activity.observe(event, this.#advance(), privateActivity, false);
      open.delete(event.toolCallId);
    }
  }

  finish() {
    // A direct adapter can expose its first signal without exposing an HTTP
    // boundary. Never add that interval on a turn with upstream measurements.
    const first = this.#counts.providerWaitMs === undefined && this.#firstActivityMs !== undefined
      ? { firstActivityMs: this.#firstActivityMs } : {};
    const durationMs = this.#advance();
    const toolActivity = this.#activity.finish(durationMs, this.#counts.toolWaitMs, this.#counts.tools);
    return { durationMs, ...this.#counts, ...first, ...(toolActivity && { toolActivity }) };
  }
}
