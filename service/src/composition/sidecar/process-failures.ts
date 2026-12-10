/** Record a closed fatal category before supervision replaces a crashed sidecar. */
import type { OperationalDiagnosticsPort } from "../../ports/index.js";
import { readSidecarProcessHealth, type SidecarProcessHealthSource } from "./process-health.js";

type FatalEvent = "uncaughtException" | "unhandledRejection";
export interface SidecarFatalSource {
  readonly pid: number;
  once(event: FatalEvent, listener: (error: unknown) => void): unknown;
  removeListener(event: FatalEvent, listener: (error: unknown) => void): unknown;
  exit(code: number): unknown;
}

/** Never derive diagnostic text from an arbitrary exception message, stack or code. */
function category(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_CORRUPT", "ERR_WORKER_OUT_OF_MEMORY",
      "ERR_MEMORY_ALLOCATION_FAILED", "ERR_STREAM_PREMATURE_CLOSE", "EMFILE", "ENOSPC", "EACCES", "EPERM"].includes(code)) return code;
    if (error instanceof TypeError) return "JS_TYPE_ERROR";
    if (error instanceof RangeError) return "JS_RANGE_ERROR";
    if (error instanceof SyntaxError) return "JS_SYNTAX_ERROR";
  } catch { /* Even an exception with a throwing property remains a closed category. */ }
  return "JS_UNCLASSIFIED_FATAL";
}

/** Keep exit-1 semantics; a failed/stalled log writer cannot suspend crash recovery. */
export function recordSidecarProcessFailures(input: {
  readonly source: SidecarFatalSource;
  readonly diagnostics: OperationalDiagnosticsPort;
  readonly schedule: (run: () => void) => unknown;
  readonly unschedule: (handle: unknown) => void;
  readonly health?: SidecarProcessHealthSource;
}): () => void {
  let failing = false, exited = false, timer: unknown;
  const exit = () => {
    if (exited) return;
    exited = true;
    if (timer !== undefined) { try { input.unschedule(timer); } catch { /* Fatal exit must remain available. */ } }
    input.source.exit(1);
  };
  const fail = (event: FatalEvent, error: unknown) => {
    if (failing) return;
    failing = true;
    try { timer = input.schedule(exit); } catch { exit(); return; }
    void Promise.resolve().then(() => input.diagnostics.record({ severity: "error", subsystem: "sidecar", stage: "process",
      code: event === "uncaughtException" ? "SIDECAR_UNCAUGHT_EXCEPTION" : "SIDECAR_UNHANDLED_REJECTION",
      reasonCode: category(error), processId: input.source.pid, outcome: "failed", retryable: true,
      ...(input.health === undefined ? {} : { counters: readSidecarProcessHealth(input.health) }),
    })).catch(() => undefined).finally(exit);
  };
  const exception = (error: unknown) => fail("uncaughtException", error);
  const rejection = (error: unknown) => fail("unhandledRejection", error);
  input.source.once("uncaughtException", exception);
  input.source.once("unhandledRejection", rejection);
  return () => {
    input.source.removeListener("uncaughtException", exception);
    input.source.removeListener("unhandledRejection", rejection);
  };
}
