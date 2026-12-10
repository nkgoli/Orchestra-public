/** FR-RUNTIME-008/009: sample an admitted native awake clock over its private pipes.
 * No wall-clock fallback, model data, credential, shell or detached process. */
import { spawn as spawnProcess } from "node:child_process";
import { dirname } from "node:path";

const FRAME_BYTES = 256;
const MAX_PENDING = 16;
const STARTUP_TIMEOUT_MS = 5_000;
const SAMPLE_TIMEOUT_MS = 1_000;

/** A clock channel failure describes only this private transport, never native output. */
function clockError(code) { return Object.assign(new Error(code), { code }); }

/** Keep one small native reader, serializing requests so a later activity never reuses an older sample. */
export function createNativeAwakeClock({ executable, spawn = spawnProcess, schedule = setTimeout, unschedule = clearTimeout }) {
  if (typeof executable !== "string" || executable.length === 0 || executable.includes("\0")) {
    throw clockError("NATIVE_AWAKE_CLOCK_UNAVAILABLE");
  }
  let closed = false;
  let serial = 0;
  let channel;
  let active;
  const queued = [];

  /** Dispose only this helper; it creates no descendants or Task execution authority. */
  function release(current) {
    if (!current || current.stopped) return;
    current.stopped = true;
    current.buffer = Buffer.alloc(0);
    try { current.child.stdin.end(); } catch { /* EOF or termination below ends the reader. */ }
    try { current.child.kill(); } catch { /* A helper which already exited owns no further work. */ }
    for (const pipe of [current.child.stdin, current.child.stdout, current.child.stderr]) {
      try { pipe.destroy(); } catch { /* Best-effort private stream cleanup. */ }
    }
  }

  /** Reject every request from the failed generation; a later explicit read may start a new reader. */
  function fail(current, code) {
    if (current !== channel) return;
    channel = undefined;
    if (active) {
      unschedule(active.timer);
      active.reject(clockError(code));
      active = undefined;
    }
    for (const request of queued.splice(0)) request.reject(clockError(code));
    release(current);
  }

  /** Accept exactly one bounded response for the in-flight request. */
  function response(current, line) {
    let value;
    try { value = JSON.parse(line.toString("utf8")); } catch { return fail(current, "NATIVE_AWAKE_CLOCK_PROTOCOL_INVALID"); }
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
        !Object.hasOwn(value, "requestId") || !Object.hasOwn(value, "awakeMilliseconds") ||
        !Number.isSafeInteger(value.requestId) || value.requestId < 1 ||
        !Number.isSafeInteger(value.awakeMilliseconds) || value.awakeMilliseconds < 0 ||
        !active || active.channel !== current || value.requestId !== active.id) {
      return fail(current, "NATIVE_AWAKE_CLOCK_PROTOCOL_INVALID");
    }
    const completed = active;
    active = undefined;
    unschedule(completed.timer);
    current.sampled = true;
    completed.resolve(value.awakeMilliseconds);
    // Drain this received chunk before issuing the next request: a second frame
    // already in the buffer cannot claim to be a freshly requested observation.
    queueMicrotask(pump);
  }

  /** Frame stdout before decoding; arbitrary output cannot build an unbounded string. */
  function observe(current, chunk) {
    if (current !== channel || current.stopped) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length && current === channel) {
      const end = bytes.indexOf(10, offset);
      const stop = end < 0 ? bytes.length : end;
      const part = bytes.subarray(offset, stop);
      if (current.buffer.length + part.length > FRAME_BYTES) return fail(current, "NATIVE_AWAKE_CLOCK_PROTOCOL_INVALID");
      current.buffer = Buffer.concat([current.buffer, part]);
      if (end < 0) return;
      const line = current.buffer;
      current.buffer = Buffer.alloc(0);
      response(current, line);
      offset = end + 1;
    }
  }

  /** Reuse a recognized headless prefix: older helpers reject this shape without opening the desktop. */
  function start() {
    let child;
    try {
      child = spawn(executable, ["--supervise-acp-runtime", "--awake-clock"], {
        cwd: dirname(executable), windowsHide: true, shell: false, detached: false, env: {}, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      for (const request of queued.splice(0)) request.reject(clockError("NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
      return undefined;
    }
    const current = { child, buffer: Buffer.alloc(0), stopped: false, sampled: false };
    channel = current;
    if (!child.stdin || !child.stdout || !child.stderr) {
      fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE");
      return undefined;
    }
    child.on("error", () => fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
    child.once("exit", () => fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
    child.once("close", () => fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
    for (const pipe of [child.stdin, child.stdout, child.stderr]) {
      pipe.on("error", () => fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
    }
    child.stdout.on("data", chunk => observe(current, chunk));
    child.stdout.once("end", () => fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
    child.stderr.on("data", () => { /* Native errors and ambient text are drained, never retained. */ });
    return current;
  }

  /** At most one request is written at a time; timeouts retire its whole private channel. */
  function pump() {
    if (closed || active || queued.length === 0) return;
    const current = channel ?? start();
    if (!current) return;
    const request = queued.shift();
    active = { ...request, channel: current, timer: undefined };
    const sampling = active;
    active.timer = schedule(() => {
      if (active === sampling) fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE");
    }, current.sampled ? SAMPLE_TIMEOUT_MS : STARTUP_TIMEOUT_MS);
    try {
      current.child.stdin.write(`${JSON.stringify({ requestId: request.id })}\n`, error => {
        if (error) fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE");
      });
    } catch { fail(current, "NATIVE_AWAKE_CLOCK_UNAVAILABLE"); }
  }

  return {
    /** Request a new native observation, never a cached timestamp or an inferred sleep interval. */
    readNow() {
      if (closed) return Promise.reject(clockError("NATIVE_AWAKE_CLOCK_CLOSED"));
      if (queued.length + Number(active !== undefined) >= MAX_PENDING) return Promise.reject(clockError("NATIVE_AWAKE_CLOCK_QUEUE_FULL"));
      if (serial === Number.MAX_SAFE_INTEGER) return Promise.reject(clockError("NATIVE_AWAKE_CLOCK_UNAVAILABLE"));
      return new Promise((resolve, reject) => {
        queued.push({ id: ++serial, resolve, reject });
        pump();
      });
    },
    /** Close idempotently; pending and later readers cannot keep shutdown waiting. */
    close() {
      if (closed) return;
      closed = true;
      fail(channel, "NATIVE_AWAKE_CLOCK_CLOSED");
    },
  };
}
