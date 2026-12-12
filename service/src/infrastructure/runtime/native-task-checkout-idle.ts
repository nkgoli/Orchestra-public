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
    let stoppedFor = "TASK_CHECKOUT_PROBE_ABORTED";
    const finish = (idle: boolean, unknown = false, code = "TASK_CHECKOUT_PROBE_INVALID_RESPONSE") => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) unschedule(timer);
      if (stopTimer !== undefined) unschedule(stopTimer);
      options.signal?.removeEventListener("abort", stop);
      if (unknown && options.unknownIsError) reject(Object.assign(new Error(code), { code }));
      else resolve(idle);
    };
    const stopFor = (code: string) => {
      if (settled || stopping) return;
      stoppedFor = code;
      stop();
    };
    const stop = () => {
      if (settled || stopping) return;
      // Refuse admission immediately, but keep custody until close confirms
      // that this leaf helper released its exclusive directory handles.
      stopping = true;
      if (timer !== undefined) { unschedule(timer); timer = undefined; }
      options.signal?.removeEventListener("abort", stop);
      if (child === undefined) { finish(false, true, stoppedFor); return; }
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
      child.on("error", () => stopFor("TASK_CHECKOUT_PROBE_PROCESS_ERROR"));
      child.stdin?.on("error", () => stopFor("TASK_CHECKOUT_PROBE_INPUT_ERROR"));
      child.stdout?.on("error", () => stopFor("TASK_CHECKOUT_PROBE_OUTPUT_ERROR"));
      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled || stopping) return;
        if (output.length + chunk.length > 1024) { stopFor("TASK_CHECKOUT_PROBE_INVALID_RESPONSE"); return; }
        output = Buffer.concat([output, chunk]);
      });
      child.on("close", code => {
        if (stopping) { finish(false, true, stoppedFor); return; }
        if (code !== 0) { finish(false, true, "TASK_CHECKOUT_PROBE_EXIT_ERROR"); return; }
        try {
          const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output));
          if (typeof value !== "object" || value === null || Array.isArray(value)) { finish(false, true); return; }
          const record = value as Record<string, unknown>;
          const reason = record["reason"];
          if (reason !== undefined && (record["unknown"] !== true || typeof reason !== "string" ||
              !["TARGET_UNCONFIRMED", "DIRECTORY_OPEN", "DIRECTORY_READ", "DIRECTORY_DEPTH", "DIRECTORY_TIMEOUT"].includes(reason))) {
            finish(false, true); return;
          }
          if (Object.keys(record).length !== (reason === undefined ? 3 : 4) || record["schemaVersion"] !== "orchestra.checkout-idle-observation.v1" ||
              typeof record["idle"] !== "boolean" || typeof record["unknown"] !== "boolean" || record["idle"] && record["unknown"]) {
            finish(false, true); return;
          }
          finish(record["idle"], record["unknown"], reason === undefined
            ? "TASK_CHECKOUT_ARCHIVE_OBSERVATION_UNKNOWN" : "TASK_CHECKOUT_PROBE_" + reason);
        } catch { finish(false, true); }
      });
      options.signal?.addEventListener("abort", stop, { once: true });
      // An injected process launcher can observe cancellation synchronously;
      // never leave its returned helper behind or arm another deadline.
      if (options.signal?.aborted) { stop(); return; }
      const schedule = options.schedule ?? ((run: () => void, delay: number) => setTimeout(run, delay));
      timer = schedule(() => stopFor("TASK_CHECKOUT_PROBE_TIMEOUT"), options.timeoutMs);
      child.stdin?.end(input);
    } catch { stopFor("TASK_CHECKOUT_PROBE_LAUNCH_ERROR"); }
  });
}
