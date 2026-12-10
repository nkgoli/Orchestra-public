/** FR-RUNTIME-005/008: await OpenCode's own V1 migration before looking up retained ACP sessions. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { runtimeLimits } from "./runtime-limits.js";

/** Only the host's isolated XDG database is inspected; a partial V2 table never proves migration completed. */
export async function openCodeMigrationRequired(environment, inspect = inspectMigration) {
  const home = environment.XDG_DATA_HOME;
  if (typeof home !== "string" || !path.isAbsolute(home)) return false;
  const configured = environment.OPENCODE_DB;
  if (configured === ":memory:") return false;
  const file = path.resolve(home, "opencode", configured || "opencode.db");
  // An ambient database override outside the admitted isolated data root is not ours to migrate.
  const root = path.resolve(home) + path.sep;
  if (!file.startsWith(root)) throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_SCOPE_INVALID");
  if (!existsSync(file)) return false;
  try { return await inspect(file); }
  catch { return true; } // The native owner diagnoses an unreadable or unfinished database.
}

/** Read fixed schema metadata and the upstream migrator's durable completion proof, never conversation content. */
async function inspectMigration(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','kv')").all().map(row => row.name));
    if (!tables.has("session") || !db.prepare("SELECT 1 FROM session LIMIT 1").get()) return false;
    if (!tables.has("kv")) return true;
    const record = db.prepare("SELECT value FROM kv WHERE key='migration.v1-v2'").get();
    return JSON.parse(record?.value ?? "null")?.phase !== "completed";
  } finally { db.close(); }
}

/** A fixed loopback readiness record is the only URL this private preflight may contact. */
export function migrationEndpoint(line) {
  let value;
  try { value = JSON.parse(line); } catch { throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID"); }
  let url;
  try { url = new URL(value?.url); } catch { throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID"); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID");
  return url.origin;
}

/** Poll actual upstream progress; completion, failure, cancellation and one absolute deadline settle the wait. */
export async function awaitOpenCodeMigration({ readStatus, signal, pause = wait }) {
  for (;;) {
    signal.throwIfAborted();
    const state = await abortable(readStatus(signal), signal);
    if (state?.status === "completed") return;
    if (state?.status === "error") throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_FAILED");
    if (!["required", "running"].includes(state?.status)) throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID");
    // This is status polling, not an assumed migration duration. The deadline never renews on progress.
    await abortable(pause(100, undefined, { signal }), signal);
  }
}

/** Preflight only unfinished legacy state, under the existing runtime-start allowance; lease EOF owns cleanup. */
export async function prepareOpenCodeMigration({ adapterEntry, environment = process.env,
  required = openCodeMigrationRequired, spawnProcess = spawn, fetchStatus = fetch,
  timeoutMs = runtimeLimits(environment).runtimeStartMs, stopMs = runtimeLimits(environment).runtimeStopMs,
  signal: parentSignal, pause = wait } = {}) {
  const started = performance.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
  let child, stopped, complete = false;
  const interrupted = new AbortController();
  const interruptedSignal = AbortSignal.any([signal, interrupted.signal]);
  const stopForSignal = () => interrupted.abort(failure("ACP_RUNTIME_OPENCODE_MIGRATION_CANCELLED"));
  process.once("SIGTERM", stopForSignal);
  process.once("SIGINT", stopForSignal);
  try {
    if (!await abortable(required(environment), interruptedSignal)) return false;
    interruptedSignal.throwIfAborted();
    const password = randomBytes(32).toString("base64url");
    child = spawnProcess(adapterEntry, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
      env: { ...environment, OPENCODE_PASSWORD: password }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    stopped = new Promise(resolve => child.once("close", resolve));
    // Drain stderr without retaining or exposing provider/path/configuration details.
    child.stderr.on("data", () => {});
    const ready = new Promise((resolve, reject) => {
      let text = "", bytes = 0, settled = false;
      child.once("error", () => reject(failure("ACP_RUNTIME_OPENCODE_MIGRATION_START_FAILED")));
      child.once("close", () => { if (!settled) reject(failure("ACP_RUNTIME_OPENCODE_MIGRATION_START_FAILED")); });
      child.stdout.on("data", chunk => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > 64 * 1024) { settled = true; reject(failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID")); return; }
        text += chunk.toString("utf8");
        const end = text.indexOf("\n");
        if (end < 0) return;
        settled = true;
        try { resolve(migrationEndpoint(text.slice(0, end))); } catch (error) { reject(error); }
      });
    });
    const endpoint = await abortable(ready, interruptedSignal);
    await awaitOpenCodeMigration({ signal: interruptedSignal, pause, readStatus: async requestSignal => {
      const response = await fetchStatus(`${endpoint}/api/experimental/migration/v1`, {
        headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
        redirect: "error", signal: requestSignal,
      });
      if (!response.ok) throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_STATUS_FAILED");
      return readStatusBody(response);
    } });
    complete = true;
    return true;
  } catch (error) {
    if (interruptedSignal.aborted) throw failure(parentSignal?.aborted || interrupted.signal.aborted
      ? "ACP_RUNTIME_OPENCODE_MIGRATION_CANCELLED" : "ACP_RUNTIME_OPENCODE_MIGRATION_TIMEOUT");
    throw error?.code?.startsWith("ACP_RUNTIME_OPENCODE_MIGRATION_") ? error : failure("ACP_RUNTIME_OPENCODE_MIGRATION_FAILED");
  } finally {
    process.removeListener("SIGTERM", stopForSignal);
    process.removeListener("SIGINT", stopForSignal);
    if (child) {
      child.stdin.on("error", () => {});
      child.stdin.end();
      // Failed/cancelled preflights have no admitted model turn. Release their exact owned process immediately.
      if (!complete && child.exitCode === null) child.kill();
      if (child.exitCode === null) {
        const cleanupDeadline = Math.min(started + timeoutMs, performance.now() + stopMs);
        const remaining = () => Math.max(1, Math.floor(cleanupDeadline - performance.now()));
        try { await abortable(stopped, AbortSignal.timeout(remaining())); }
        catch {
          if (child.exitCode === null) child.kill();
          try { await abortable(stopped, AbortSignal.timeout(remaining())); }
          catch { throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_STOP_FAILED"); }
        }
      }
    }
  }
}

/** Bound actual status bytes before decoding, including a streaming or malformed error response. */
async function readStatusBody(response) {
  if (!response.body) throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID");
  const reader = response.body.getReader(), chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > 16 * 1024) throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID");
      chunks.push(chunk.value);
    }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { throw failure("ACP_RUNTIME_OPENCODE_MIGRATION_PROTOCOL_INVALID"); }
  } finally { void reader.cancel().catch(() => {}); }
}

/** A non-cooperating producer cannot outlive cancellation or the absolute start deadline. */
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) { Promise.resolve(promise).catch(() => {}); reject(signal.reason); return; }
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function failure(code) { return Object.assign(new Error(code), { code }); }
