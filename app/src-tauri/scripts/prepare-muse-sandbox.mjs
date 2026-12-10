/** FR-RUNTIME-005/008: observe Muse's actual Windows MSP sandbox before paid work. Never disable enforcement or run setup implicitly. */
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

/** A private initialize-only host reports its own readiness; no model turn or Task is created. */
export async function prepareMuseSandbox({ executable, environment, cwd, timeoutMs },
  { platform = process.platform, spawnProcess = spawn } = {}) {
  if (platform !== "win32") return "notApplicable";
  if (!isAbsolute(executable) || !isAbsolute(cwd) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("ACP_RUNTIME_MUSE_SANDBOX_PROBE_INVALID");
  }
  return new Promise((resolve, reject) => {
    const child = spawnProcess(executable, ["serve", "--trust-workspace"], {
      cwd, env: environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    let bytes = 0, stderrBytes = 0, buffer = "", result, failure, settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      failure ? reject(new Error(failure)) : result === undefined
        ? reject(new Error("ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED")) : resolve(result);
    };
    const stop = code => {
      failure ??= code;
      child.stdin.end();
      child.kill();
    };
    // The existing runtime startup deadline bounds startup and owned-child shutdown.
    const timer = setTimeout(() => { stop("ACP_RUNTIME_MUSE_SANDBOX_PROBE_TIMEOUT"); finish(); }, timeoutMs);
    child.on("error", () => { failure ??= "ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED"; finish(); });
    child.on("close", finish);
    child.stdin.on("error", () => { if (result === undefined) stop("ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED"); });
    child.stderr.on("data", data => {
      stderrBytes += data.length;
      if (stderrBytes > 256 * 1024) stop("ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED");
    });
    child.stdout.on("data", data => {
      bytes += data.length;
      if (bytes > 256 * 1024) { stop("ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED"); return; }
      buffer += data.toString("utf8");
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (!message || typeof message !== "object" || Array.isArray(message)) continue;
        if (message.id !== 1 || message.method !== undefined || result !== undefined || failure !== undefined) continue;
        if (message.error || !message.result || typeof message.result !== "object" || Array.isArray(message.result)) {
          stop("ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED"); return;
        }
        const availability = message.result.sandboxAvailability;
        if (availability === "unavailable" || availability === "disabled") {
          stop(availability === "disabled" ? "ACP_RUNTIME_MUSE_SANDBOX_DISABLED" : "ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE"); return;
        }
        // Older hosts did not report this capability; unknown is never called available.
        result = availability === "available" ? "available" : "unknown";
        child.stdin.end();
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      clientInfo: { name: "orchestra_sandbox_readiness", version: "1" }, capabilities: { requestedCapabilities: ["userShell"] },
    } }) + "\n");
  });
}
