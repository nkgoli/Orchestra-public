/**
 * ADR-254/256/257: stdio shim between ACPX and a pinned ACP adapter. It applies
 * one named profile from acp-adapter-profiles.js to the newline-delimited
 * JSON-RPC stream in both directions and forwards everything else unchanged.
 * A JavaScript adapter entry runs under Node; a native one (Copilot) starts
 * directly (ADR-384).
 *
 *   node acp-adapter-shim.js <profile> <adapter-entry> [adapter arguments...]
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createInterface } from "node:readline";
import process from "node:process";
import { ACP_ADAPTER_PROFILES, adapterProcess } from "./acp-adapter-profiles.js";
import { prepareOpenCodeMigration } from "./open-code-migration.js";

const [profileName, adapterEntry, ...adapterArguments] = process.argv.slice(2);
const profile = Object.hasOwn(ACP_ADAPTER_PROFILES, profileName ?? "") ? ACP_ADAPTER_PROFILES[profileName] : undefined;
if (profile === undefined || !adapterEntry) throw new Error("ACP_ADAPTER_SHIM_PROFILE_INVALID");
// ADR-256: each adapter process keeps its own usage file, so every thread in it, subagents included, belongs to
// this adapter's session. A file left by an earlier process with the same ID is not counted.
const usageFile = process.env.ORCHESTRA_ACP_USAGE_FILE ? `${process.env.ORCHESTRA_ACP_USAGE_FILE}.${process.pid}` : undefined;
const removeUsageFile = () => { if (usageFile !== undefined) rmSync(usageFile, { force: true }); };
try { removeUsageFile(); } catch { /* The app-server shim replaces the file on its first count. */ }
const stream = profile.stream({ usageFile });
const adapter = adapterProcess(adapterEntry, adapterArguments);
// ACPX owns this stdin lease. Observe EOF during native migration as well as after startup,
// buffering only its initial bounded protocol request until the adapter is ready.
let child;
const startupInput = [];
let startupInputBytes = 0;
const inputLease = new AbortController();
const fromClient = createInterface({ input: process.stdin, crlfDelay: Infinity });
fromClient.on("line", (line) => {
  if (child) { child.stdin.write(`${stream.toAdapter(line)}\n`); return; }
  startupInputBytes += Buffer.byteLength(line, "utf8") + 1;
  // The host's existing request-frame contract is 256 KiB, including session startup.
  if (startupInputBytes > 256 * 1024) {
    inputLease.abort(Object.assign(new Error("ACP_ADAPTER_SHIM_START_FRAME_TOO_LARGE"), { code: "ACP_ADAPTER_SHIM_START_FRAME_TOO_LARGE" }));
  } else startupInput.push(line);
});
fromClient.on("close", () => {
  inputLease.abort();
  child?.stdin.end();
});
if (profileName === "opencode") {
  try { await prepareOpenCodeMigration({ adapterEntry, signal: inputLease.signal }); }
  catch (error) { fromClient.close(); throw error; }
  inputLease.signal.throwIfAborted();
}
child = spawn(adapter.command, adapter.args, {
  env: { ...process.env, ...profile.environment, ...(usageFile === undefined ? {} : { ORCHESTRA_ACP_USAGE_FILE: usageFile }) },
  stdio: ["pipe", "pipe", "inherit"],
  windowsHide: true,
});
for (const line of startupInput) child.stdin.write(`${stream.toAdapter(line)}\n`);
if (fromClient.closed) child.stdin.end();
child.stdin.on("error", () => undefined);
const fromAdapter = createInterface({ input: child.stdout, crlfDelay: Infinity });
fromAdapter.on("line", (line) => {
  for (const out of stream.fromAdapter(line)) process.stdout.write(`${out}\n`);
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
child.once("error", () => { try { removeUsageFile(); } catch { /* Usage evidence never changes the exit. */ } process.exit(1); });
// Drain the adapter's output before exiting with its status.
child.once("close", (code, signal) => {
  try { removeUsageFile(); } catch { /* Usage evidence never changes the exit. */ }
  process.exit(code ?? (signal ? 1 : 0));
});
