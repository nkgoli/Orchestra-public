/**
 * ADR-419: the runtime host's sign-in entry. The service starts it for Codex or Claude Code with the installed program
 * discovery found and a turn's minimal environment, but without NO_BROWSER and outside the turns' kill-on-close Job
 * Object, and sends one `auth.signIn` or `auth.signOut` over the host's private JSONL protocol. Answers carry only
 * bounded codes.
 */
import { mkdir } from "node:fs/promises";
import path, { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { writeCodexLauncher } from "./acp-adapter-profiles.js";
import { expectedSignInMethod, Operation, signIn, signOut } from "./agent-sign-in.js";

const PROTOCOL_VERSION = "orchestra.acp-runtime-host.v1";
const MAX_FRAME_BYTES = 256 * 1024;

/** Codes this entry answers; anything else becomes AGENT_SIGN_IN_FAILED or AGENT_SIGN_OUT_FAILED. */
const CODES = new Set(["AGENT_SIGN_IN_UNAVAILABLE", "AGENT_SIGN_IN_FAILED", "AGENT_SIGN_IN_CANCELLED",
  "AGENT_SIGN_OUT_UNAVAILABLE", "AGENT_SIGN_OUT_FAILED", "AGENT_CONNECTOR_FAILED", "AGENT_CONNECTOR_TIMEOUT",
  "AGENT_SIGN_IN_BUSY", "METHOD_UNSUPPORTED", "AGENT_SIGN_IN_CONFIGURATION_INVALID"]);

/** Serve the host protocol on stdin and stdout until shutdown or the end of input. */
async function main() {
  const agent = process.env.ORCHESTRA_ACP_AGENT;
  const adapterEntry = process.env.ORCHESTRA_ACP_ADAPTER_ENTRY;
  const stateDir = process.env.ORCHESTRA_ACP_STATE_DIR;
  // ADR-496: a separate account signs in with its own method, in its own absolute Claude Code folder.
  const account = process.env.ORCHESTRA_ACP_SIGN_IN_ACCOUNT || undefined;
  const configured = expectedSignInMethod(agent, account) !== undefined && typeof adapterEntry === "string" && isAbsolute(adapterEntry) &&
    typeof stateDir === "string" && isAbsolute(stateDir) &&
    (account === undefined || (typeof process.env.CLAUDE_CONFIG_DIR === "string" && isAbsolute(process.env.CLAUDE_CONFIG_DIR)));
  let operation;
  let closing = false;
  const send = (frame) => process.stdout.write(`${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...frame })}\n`);
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await operation?.stop();
    process.exit(0);
  };
  const environment = async () => {
    if (!configured) throw coded("AGENT_SIGN_IN_CONFIGURATION_INVALID");
    const env = { ...process.env };
    delete env.NO_BROWSER;
    if (agent === "codex") {
      await mkdir(stateDir, { recursive: true });
      env.CODEX_PATH = await writeCodexLauncher(stateDir, path.dirname(fileURLToPath(import.meta.url)));
    }
    return env;
  };
  const run = async (method) => {
    if (method === "health") return { ready: configured };
    if (method === "shutdown") { setImmediate(() => void shutdown()); return { closing: true }; }
    if (method !== "auth.signIn" && method !== "auth.signOut") throw coded("METHOD_UNSUPPORTED");
    if (operation !== undefined) throw coded("AGENT_SIGN_IN_BUSY");
    operation = new Operation();
    try {
      const input = { agent, account, adapterEntry, environment: await environment(), operation };
      return method === "auth.signIn" ? await signIn(input) : await signOut(input);
    } finally {
      operation = undefined;
    }
  };
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
    if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) return;
    const request = parseJson(line);
    if (!isRecord(request) || request.protocolVersion !== PROTOCOL_VERSION || typeof request.id !== "string" ||
        typeof request.method !== "string") return;
    void run(request.method).then(
      (result) => send({ kind: "response", id: request.id, ok: true, result }),
      (error) => send({ kind: "response", id: request.id, ok: false, error: {
        code: CODES.has(error?.code) ? error.code : request.method === "auth.signOut" ? "AGENT_SIGN_OUT_FAILED" : "AGENT_SIGN_IN_FAILED",
        retryable: false,
      } }),
    );
  }).on("close", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

function coded(code) {
  return Object.assign(new Error(code), { code });
}

function parseJson(line) {
  try { return JSON.parse(line); } catch { return undefined; }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

await main();
