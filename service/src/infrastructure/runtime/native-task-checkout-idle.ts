/** FR-RUNTIME-004/NFR-REL-001: consume only a bounded observation from the release-owned native helper. */
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

/** Unknown, timeout, an older helper or malformed output always retains the checkout. */
export async function observeNativeTaskCheckoutIdle(options: {
  readonly executable: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Existing runtime stop budget; a killed helper must release its directory handles before returning. */
  readonly stopTimeoutMs?: number;
  readonly input: { readonly workspaceRoot: string; readonly projectRoot: string };
  /** Maintenance diagnostics distinguish uncertain proof from a positively observed busy directory. */
  readonly unknownIsError?: boolean;
  readonly signal?: AbortSignal;
  readonly spawnProcess?: typeof spawn;
  readonly schedule?: (run: () => void, delayMs: number) => unknown;
  readonly unschedule?: (handle: unknown) => void;
}): Promise<boolean> {
  if (options.signal?.aborted) return false;
  const stopTimeoutMs = options.stopTimeoutMs ?? options.timeoutMs;
  if (![options.executable, options.cwd, options.input.workspaceRoot, options.input.projectRoot].every(isAbsolute) ||
      !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 ||
      !Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs < 1) return false;
  const input = JSON.stringify({ schemaVersion: "orchestra.checkout-idle-probe.v1", ...options.input });
  if (Buffer.byteLength(input) > 32 * 1024) return false;
  return new Promise((resolve, reject) => {
    let settled = false, stopping = false, output = Buffer.alloc(0), timer: unknown, stopTimer: unknown;
    let child: ReturnType<typeof spawn> | undefined;
    const unschedule = options.unschedule ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const finish = (idle: boolean, unknown = false) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) unschedule(timer);
      if (stopTimer !== undefined) unschedule(stopTimer);
      options.signal?.removeEventListener("abort", stop);
      if (unknown && options.unknownIsError) reject(Object.assign(new Error("TASK_CHECKOUT_ARCHIVE_OBSERVATION_UNKNOWN"),
        { code: "TASK_CHECKOUT_ARCHIVE_OBSERVATION_UNKNOWN" }));
      else resolve(idle);
    };
    const stop = () => {
      if (settled || stopping) return;
      // Refuse admission immediately, but keep custody until close confirms
      // that this leaf helper released its exclusive directory handles.
      stopping = true;
      if (timer !== undefined) { unschedule(timer); timer = undefined; }
      options.signal?.removeEventListener("abort", stop);
      if (child === undefined) { finish(false, true); return; }
      const schedule = options.schedule ?? ((run: () => void, delay: number) => setTimeout(run, delay));
      stopTimer = schedule(() => {
        if (settled) return;
        settled = true;
        if (stopTimer !== undefined) unschedule(stopTimer);
        options.signal?.removeEventListener("abort", stop);
        // Optional maintenance may log/defer this observation. It must never
        // claim that an unconfirmed helper stop released filesystem custody.
        reject(Object.assign(new Error("TASK_CHECKOUT_PROBE_STOP_UNCONFIRMED"), {
          code: "TASK_CHECKOUT_PROBE_STOP_UNCONFIRMED",
        }));
      }, stopTimeoutMs);
      try { child?.kill(); } catch { /* A helper already gone needs no further action. */ }
    };
    try {
      // This exact malformed legacy-supervision shape is rejected by older
      // helpers before any effect, rather than falling through to their GUI.
      child = (options.spawnProcess ?? spawn)(options.executable, ["--supervise-acp-runtime", "--checkout-idle-probe"],
        { cwd: options.cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: {} });
      child.on("error", stop);
      child.stdin?.on("error", stop);
      child.stdout?.on("error", stop);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled || stopping) return;
        if (output.length + chunk.length > 1024) { stop(); return; }
        output = Buffer.concat([output, chunk]);
      });
      child.on("close", code => {
        if (stopping) { finish(false, true); return; }
        if (code !== 0) { finish(false, true); return; }
        try {
          const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output));
          if (typeof value !== "object" || value === null || Array.isArray(value)) { finish(false, true); return; }
          const record = value as Record<string, unknown>;
          if (Object.keys(record).length !== 3 || record["schemaVersion"] !== "orchestra.checkout-idle-observation.v1" ||
              typeof record["idle"] !== "boolean" || typeof record["unknown"] !== "boolean" || record["idle"] && record["unknown"]) {
            finish(false, true); return;
          }
          finish(record["idle"], record["unknown"]);
        } catch { finish(false, true); }
      });
      options.signal?.addEventListener("abort", stop, { once: true });
      // An injected process launcher can observe cancellation synchronously;
      // never leave its returned helper behind or arm another deadline.
      if (options.signal?.aborted) { stop(); return; }
      const schedule = options.schedule ?? ((run: () => void, delay: number) => setTimeout(run, delay));
      timer = schedule(stop, options.timeoutMs);
      child.stdin?.end(input);
    } catch { stop(); }
  });
}
