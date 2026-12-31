/** Read aggregate GPU load from the release-owned native supervisor. Never
 * invoke a shell, pass project input or expose per-device/process counters. */
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

/** One bounded sample in percent. Older supervisors, cancellation, missing
 * counters and malformed output are unknown, never an idle GPU. */
export async function observeNativeGpuPressure(executable: string | undefined, signal: AbortSignal,
  run: typeof execFile = execFile): Promise<number | undefined> {
  if (!executable || !isAbsolute(executable) || signal.aborted) return;
  return new Promise(resolve => {
    try {
      run(executable, ["--supervise-acp-runtime", "--gpu-pressure"], {
        windowsHide: true, signal, timeout: 2_000, maxBuffer: 32, encoding: "utf8",
        env: { SYSTEMROOT: process.env["SYSTEMROOT"], WINDIR: process.env["WINDIR"] },
      }, (error, output) => {
        const value = typeof output === "string" ? output.trim() : "";
        resolve(!error && !signal.aborted && /^(?:100|[1-9]?\d)$/u.test(value) ? Number(value) : undefined);
      });
    } catch { resolve(undefined); }
  });
}
