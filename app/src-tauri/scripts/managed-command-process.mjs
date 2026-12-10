/** FR-RUNTIME-004/008: launch and stop a command tree using the admitted native owner. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

/** Native ownership is mandatory on Windows; the portable test host owns a process group. */
export function startManagedCommand({ command, cwd, environment, receiptPath,
  supervisorExecutable = environment.ORCHESTRA_ACP_PROCESS_SUPERVISOR,
  nodeExecutable = process.execPath, platform = process.platform, spawnProcess = spawn }) {
  if (platform === "win32" && (!supervisorExecutable || !path.isAbsolute(supervisorExecutable))) {
    throw Object.assign(new Error("COMMAND_PROCESS_OWNERSHIP_UNAVAILABLE"), { code: "COMMAND_PROCESS_OWNERSHIP_UNAVAILABLE" });
  }
  const child = platform === "win32"
    ? spawnProcess(supervisorExecutable, ["--supervise-acp-runtime", nodeExecutable,
      fileURLToPath(new URL("./managed-command-entry.mjs", import.meta.url)), receiptPath, String(process.pid)], {
        cwd, env: { ...environment, ORCHESTRA_OWNED_COMMAND: JSON.stringify({ command }) },
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      })
    : spawnProcess("/bin/sh", ["-c", command], { cwd, env: environment, detached: true,
      stdio: ["ignore", "pipe", "pipe"] });
  // A command which exits must not abandon daemonized descendants. Stop only
  // the fresh group we created, before its parent identity could be reused.
  let exited = false, closed = false;
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  child.once("exit", () => { exited = true; if (platform !== "win32") killGroup(); });
  const completion = new Promise(resolve => child.once("close", () => { closed = true; resolve(); }));
  let stopping;
  return { child, stop() {
    stopping ??= (async () => {
      if (!exited) {
        if (platform === "win32") child.kill("SIGKILL");
        else killGroup();
      }
      let timer;
      try {
        await Promise.race([completion, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("COMMAND_PROCESS_STOP_UNCONFIRMED")), 10_000);
        })]);
      } finally { clearTimeout(timer); }
      if (!closed) throw new Error("COMMAND_PROCESS_STOP_UNCONFIRMED");
      if (platform === "win32") {
        const proof = spawnProcess(supervisorExecutable, ["--quiesce-acp-runtime", receiptPath], {
          cwd: path.dirname(supervisorExecutable), stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
        });
        let output = "";
        proof.stdout.on("data", chunk => { if (output.length < 4096) output += chunk.toString("utf8"); });
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { proof.kill(); reject(new Error("COMMAND_PROCESS_STOP_UNCONFIRMED")); }, 10_000);
          proof.once("error", () => { clearTimeout(timeout); reject(new Error("COMMAND_PROCESS_STOP_UNCONFIRMED")); });
          proof.once("close", code => {
            clearTimeout(timeout);
            let receipt;
            try { receipt = JSON.parse(output); } catch { /* Closed proof only. */ }
            if (code === 0 && receipt?.schemaVersion === "orchestra.acp-process-observation.v1" && receipt.state === "stopped") resolve();
            else reject(new Error("COMMAND_PROCESS_STOP_UNCONFIRMED"));
          });
        });
      }
    })();
    return stopping;
  } };
}
