/** Content-free process gauges; one pending diagnostic and an unreferenced timer cannot hold up the sidecar. */
import type { OperationalDiagnosticEvent, OperationalDiagnosticsPort } from "../../ports/index.js";

export interface SidecarProcessHealthSource {
  memoryUsage(): { readonly rss: number; readonly heapUsed: number; readonly heapTotal: number;
    readonly external: number; readonly arrayBuffers: number };
  heapSizeLimit(): number;
  uptime(): number;
}

type HealthGauge = "rssBytes" | "heapUsedBytes" | "heapTotalBytes" | "externalBytes" | "arrayBufferBytes" | "heapLimitBytes" | "uptimeMs";
export type SidecarProcessHealthCounters = Readonly<Partial<Record<HealthGauge, number>>>;

/** Select only known finite nonnegative numeric facts; unavailable readings are omitted, never replaced with zero. */
export function readSidecarProcessHealth(source: SidecarProcessHealthSource): SidecarProcessHealthCounters {
  const counters: Partial<Record<HealthGauge, number>> = {};
  const add = (name: HealthGauge, read: () => unknown) => {
    try {
      const value = read();
      if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) counters[name] = Math.floor(value);
    } catch { /* A failed measurement is not a process failure and carries no error text. */ }
  };
  try {
    const memory = source.memoryUsage();
    add("rssBytes", () => memory.rss);
    add("heapUsedBytes", () => memory.heapUsed);
    add("heapTotalBytes", () => memory.heapTotal);
    add("externalBytes", () => memory.external);
    add("arrayBufferBytes", () => memory.arrayBuffers);
  } catch { /* Independent heap-limit and uptime readings can remain available. */ }
  add("heapLimitBytes", () => source.heapSizeLimit());
  add("uptimeMs", () => source.uptime() * 1_000);
  return counters;
}

export interface SidecarProcessHealthTimer { unref(): unknown }
export type SidecarProcessStopCause = "SIGINT" | "SIGTERM" | "authenticatedShutdown";
export interface SidecarProcessHealthObserver {
  dispose(): void;
  stopRequested(cause: SidecarProcessStopCause): void;
}

/** Diagnostics cadence is fixed observation overhead, not a work, retry, model or token limit. */
export const SIDECAR_PROCESS_HEALTH_INTERVAL_MS = 30_000;

/** Start best-effort observations without awaiting the writer or retaining a growing sample backlog. */
export function observeSidecarProcessHealth(input: {
  readonly source: SidecarProcessHealthSource;
  readonly processId: number;
  readonly diagnostics: OperationalDiagnosticsPort;
  readonly schedule: (run: () => void, intervalMs: number) => SidecarProcessHealthTimer;
  readonly unschedule: (handle: SidecarProcessHealthTimer) => void;
}): SidecarProcessHealthObserver {
  let disposed = false, pending = false, stopRecorded = false;
  let timer: SidecarProcessHealthTimer | undefined;
  const publish = (event: OperationalDiagnosticEvent, done: () => void = () => undefined) => {
    void Promise.resolve().then(() => input.diagnostics.record(event)).catch(() => undefined).finally(done);
  };
  const sample = () => {
    if (disposed || pending) return;
    pending = true;
    publish({ severity: "info", subsystem: "sidecar", stage: "process", code: "SIDECAR_PROCESS_HEALTH",
      processId: input.processId, counters: readSidecarProcessHealth(input.source) }, () => { pending = false; });
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) { try { input.unschedule(timer); } catch { /* Telemetry never controls service shutdown. */ } }
    timer = undefined;
  };
  try {
    timer = input.schedule(sample, SIDECAR_PROCESS_HEALTH_INTERVAL_MS);
    timer.unref();
  } catch { dispose(); }
  sample();
  return {
    dispose,
    stopRequested(cause) {
      if (stopRecorded) return;
      stopRecorded = true;
      dispose();
      publish({ severity: "info", subsystem: "sidecar", stage: "process", code: "SIDECAR_PROCESS_STOP_REQUESTED",
        reasonCode: cause === "SIGINT" ? "SIGNAL_SIGINT" : cause === "SIGTERM" ? "SIGNAL_SIGTERM" : "AUTHENTICATED_SHUTDOWN", processId: input.processId,
        counters: readSidecarProcessHealth(input.source) });
    },
  };
}
