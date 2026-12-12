/** Windows-only one-shot approval broker. No key or approval is accepted from an agent. */
import { spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";

/** Use the signed-in desktop's native prompt and send a fixed request only after the human consents. */
export function approveAsset({ requestId, prompt }, { signal, progress }) {
  signal.throwIfAborted();
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !isAbsolute(root))
    throw new Error("THREE_D_APPROVAL_UNAVAILABLE");
  return new Promise((resolve, reject) => {
    const child = spawn(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "request-fal-asset.ps1")],
      { cwd: import.meta.dirname, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    let received = "", submitted = false;
    const stop = () => child.kill();
    signal.addEventListener("abort", stop, { once: true });
    child.stdin.on("error", stop);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (received.length + chunk.length > 8192) { stop(); return; }
      received += chunk;
      // The broker cannot submit until we have recorded the transition. EOF means do nothing.
      if (!submitted && !signal.aborted && /^approved\r?\n$/u.test(received)) {
        submitted = true;
        progress("submitting");
        child.stdin.end("submit " + requestId + "\n");
      }
    });
    child.on("error", () => reject(new Error("THREE_D_APPROVAL_UNAVAILABLE")));
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      const lines = received.trim().split(/\r?\n/u);
      if (!code && !submitted && lines.length === 1 && lines[0] === "declined")
        return reject(new Error("THREE_D_APPROVAL_DECLINED"));
      if (code !== 0 || !submitted || lines.length !== 2)
        return reject(new Error(submitted ? "THREE_D_PAYMENT_UNCERTAIN" : "THREE_D_APPROVAL_UNAVAILABLE"));
      resolve(lines[1]);
    });
    child.stdin.write(JSON.stringify({ requestId, prompt }) + "\n");
  });
}
