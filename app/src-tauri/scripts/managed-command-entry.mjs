/** Headless command entry inside the native supervisor's non-breakaway Job Object. */
import { spawn } from "node:child_process";
const input = JSON.parse(process.env.ORCHESTRA_OWNED_COMMAND ?? "null");
delete process.env.ORCHESTRA_OWNED_COMMAND;
if (!input || typeof input.command !== "string" || !input.command || Buffer.byteLength(input.command) > 65536) {
  throw new Error("COMMAND_INPUT_INVALID");
}
const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", input.command], {
  cwd: process.cwd(), env: process.env, windowsHide: true, stdio: ["ignore", "inherit", "inherit"],
});
child.once("error", () => { process.exitCode = 70; });
child.once("exit", code => { process.exitCode = code ?? 70; });
