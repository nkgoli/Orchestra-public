/**
 * ADR-419: sign the person in to, or out of, Codex or Claude Code through the agent's own ACP connector. Only the
 * method this module names for each agent is used. The connector opens the system browser itself; its error stream
 * is discarded, and the sign-in page's address, codes, tokens and output never leave it: callers get bounded codes.
 */
import { spawn } from "node:child_process";
import process from "node:process";

/** A connector line longer than this ends the sign-in; ACP answers here are small. */
const MAX_CONNECTOR_LINE_BYTES = 1024 * 1024;
const INITIALIZE_MS = 60_000;
const SIGN_OUT_MS = 60_000;
/** Short enough that the whole stop fits inside the host client's own close grace. */
const STOP_GRACE_MS = 1_000;
/** Terminal sign-in arguments a connector may advertise: a few plain words, never a shell line. */
const MAX_TERMINAL_ARGUMENTS = 16;
const TERMINAL_ARGUMENT = /^[A-Za-z0-9][A-Za-z0-9._:=/-]{0,63}$|^--?[A-Za-z0-9][A-Za-z0-9._:=/-]{0,63}$/u;

/** ADR-419: the one sign-in method each connector may use. Anything else is "Sign-in unavailable". */
export const SIGN_IN_METHODS = Object.freeze({
  codex: Object.freeze({ id: "chat-gpt", type: "agent" }),
  claude: Object.freeze({ id: "claude-ai-login", type: "terminal" }),
});

/**
 * ADR-496: the one method for each separate account. Claude Code's Anthropic Console sign-in bills the API; it runs with
 * the account's own CLAUDE_CONFIG_DIR, so the usual sign-in is untouched.
 */
export const ACCOUNT_SIGN_IN_METHODS = Object.freeze({
  claude: Object.freeze({ anthropicApi: Object.freeze({ id: "console-login", type: "terminal" }) }),
});

/** The method for this agent, or for one of its separate accounts; undefined when there is none. */
export function expectedSignInMethod(agent, account) {
  if (account === undefined) return SIGN_IN_METHODS[agent];
  const methods = Object.hasOwn(ACCOUNT_SIGN_IN_METHODS, agent) ? ACCOUNT_SIGN_IN_METHODS[agent] : undefined;
  return methods !== undefined && Object.hasOwn(methods, account) ? methods[account] : undefined;
}

/**
 * Find this agent's sign-in method among the connector's advertised `authMethods`. An agent method runs through
 * `authenticate`; a terminal method runs the connector again with exactly its advertised arguments. A terminal method
 * that sets environment variables, or whose arguments are not plain words, is not used.
 */
export function signInMethod(agent, authMethods, account) {
  const expected = expectedSignInMethod(agent, account);
  if (expected === undefined || !Array.isArray(authMethods)) return undefined;
  const method = authMethods.find((entry) => isRecord(entry) && entry.id === expected.id);
  if (method === undefined) return undefined;
  const type = method.type ?? "agent";
  if (type !== expected.type) return undefined;
  if (type === "agent") return { kind: "agent", methodId: expected.id };
  const args = method.args ?? [];
  if (!Array.isArray(args) || args.length > MAX_TERMINAL_ARGUMENTS ||
      !args.every((value) => typeof value === "string" && TERMINAL_ARGUMENT.test(value))) return undefined;
  if (method.env !== undefined && method.env !== null && (!isRecord(method.env) || Object.keys(method.env).length > 0)) {
    return undefined;
  }
  return { kind: "terminal", args: [...args] };
}

/** True when the connector advertised ACP `logout`. */
export function supportsLogout(initializeResult) {
  return isRecord(initializeResult) && isRecord(initializeResult.agentCapabilities) &&
    isRecord(initializeResult.agentCapabilities.auth) && isRecord(initializeResult.agentCapabilities.auth.logout);
}

/** A JSON-RPC client for one connector process. Agent requests to the client are answered "method not found". */
export class ConnectorConnection {
  #child;
  #pending = new Map();
  #nextId = 1;
  #exited;
  #failure;

  constructor(child) {
    this.#child = child;
    this.#exited = new Promise((resolve) => child.once("close", resolve));
    child.once("error", () => this.#fail("AGENT_CONNECTOR_FAILED"));
    child.once("close", () => this.#fail("AGENT_CONNECTOR_FAILED"));
    child.stdin.on("error", () => this.#fail("AGENT_CONNECTOR_FAILED"));
    let pending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        this.#receive(line);
      }
      if (Buffer.byteLength(pending, "utf8") > MAX_CONNECTOR_LINE_BYTES) {
        pending = "";
        this.#fail("AGENT_CONNECTOR_FAILED");
        this.stop();
      }
    });
  }

  /** Send one request and wait for its answer; `timeoutMs` undefined waits as long as the service lets it. */
  request(method, params, timeoutMs) {
    if (this.#failure !== undefined) return Promise.reject(coded(this.#failure));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.#pending.delete(id);
        reject(coded("AGENT_CONNECTOR_TIMEOUT"));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => { if (timer !== undefined) clearTimeout(timer); resolve(value); },
        reject: (error) => { if (timer !== undefined) clearTimeout(timer); reject(error); },
      });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Close the connector's input, then end it if it has not exited within the grace period. */
  async stop() {
    try { this.#child.stdin.end(); } catch { /* the exit below is what counts */ }
    if (await Promise.race([this.#exited.then(() => true), delay(STOP_GRACE_MS).then(() => false)])) return;
    try { this.#child.kill(); } catch { /* already gone */ }
    if (await Promise.race([this.#exited.then(() => true), delay(STOP_GRACE_MS).then(() => false)])) return;
    try { this.#child.kill("SIGKILL"); } catch { /* already gone */ }
    await this.#exited;
  }

  #receive(line) {
    const message = parseJson(line);
    if (!isRecord(message)) return;
    if (message.method !== undefined && message.id !== undefined) {
      this.#write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (message.method !== undefined) return;
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    this.#pending.delete(message.id);
    if (message.error !== undefined) pending.reject(coded("AGENT_CONNECTOR_REFUSED"));
    else pending.resolve(message.result);
  }

  #write(message) {
    try { this.#child.stdin.write(`${JSON.stringify(message)}\n`); } catch { this.#fail("AGENT_CONNECTOR_FAILED"); }
  }

  #fail(code) {
    if (this.#failure !== undefined) return;
    this.#failure = code;
    for (const pending of this.#pending.values()) pending.reject(coded(code));
    this.#pending.clear();
  }
}

/** Start the connector as its ACP server, or with a terminal method's arguments. Its error stream is discarded. */
function startConnector(adapterEntry, environment, args = [], spawnProcess = spawn) {
  return spawnProcess(process.execPath, [adapterEntry, ...args], {
    env: environment,
    stdio: args.length === 0 ? ["pipe", "pipe", "ignore"] : ["ignore", "ignore", "ignore"],
    windowsHide: true,
  });
}

/** The connector processes of one sign-in or sign-out; `stop()` ends whichever runs now. */
export class Operation {
  #processes = new Set();
  #stopped = false;

  get stopped() { return this.#stopped; }

  track(child) {
    this.#processes.add(child);
    child.once("close", () => this.#processes.delete(child));
    if (this.#stopped) stopChild(child);
    return child;
  }

  async stop() {
    this.#stopped = true;
    await Promise.all([...this.#processes].map(stopChild));
  }
}

/** Run one sign-in through the connector. Resolves `{ state: "signedIn" }`; rejects with a bounded code. */
export async function signIn({ agent, account, adapterEntry, environment, operation = new Operation(), spawnProcess = spawn }) {
  if (expectedSignInMethod(agent, account) === undefined) throw coded("AGENT_SIGN_IN_UNAVAILABLE");
  const connection = new ConnectorConnection(operation.track(startConnector(adapterEntry, environment, [], spawnProcess)));
  let method;
  try {
    method = signInMethod(agent, (await initialize(connection))?.authMethods, account);
    if (method === undefined) throw coded("AGENT_SIGN_IN_UNAVAILABLE");
    if (method.kind === "agent") {
      await connection.request("authenticate", { methodId: method.methodId }).catch((error) => {
        throw coded(operation.stopped ? "AGENT_SIGN_IN_CANCELLED" : error?.code === "AGENT_CONNECTOR_REFUSED"
          ? "AGENT_SIGN_IN_FAILED" : error?.code ?? "AGENT_SIGN_IN_FAILED");
      });
      return { state: "signedIn" };
    }
  } finally {
    await connection.stop();
  }
  // ACP terminal method: the connector runs again, as a separate process, with exactly its advertised arguments.
  if (operation.stopped) throw coded("AGENT_SIGN_IN_CANCELLED");
  const child = operation.track(startConnector(adapterEntry, environment, method.args, spawnProcess));
  const exit = await new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve(code));
  });
  if (operation.stopped) throw coded("AGENT_SIGN_IN_CANCELLED");
  if (exit !== 0) throw coded("AGENT_SIGN_IN_FAILED");
  return { state: "signedIn" };
}

/** Sign out through the connector's ACP `logout`. Resolves `{ state: "signedOut" }`; rejects with a bounded code. */
export async function signOut({ agent, account, adapterEntry, environment, operation = new Operation(), spawnProcess = spawn }) {
  if (expectedSignInMethod(agent, account) === undefined) throw coded("AGENT_SIGN_OUT_UNAVAILABLE");
  const connection = new ConnectorConnection(operation.track(startConnector(adapterEntry, environment, [], spawnProcess)));
  try {
    const initialized = await initialize(connection);
    if (!supportsLogout(initialized)) throw coded("AGENT_SIGN_OUT_UNAVAILABLE");
    await connection.request("logout", {}, SIGN_OUT_MS).catch((error) => {
      throw coded(error?.code === "AGENT_CONNECTOR_REFUSED" ? "AGENT_SIGN_OUT_FAILED" : error?.code ?? "AGENT_SIGN_OUT_FAILED");
    });
    return { state: "signedOut" };
  } finally {
    await connection.stop();
  }
}

/**
 * ACP `initialize` with terminal sign-in only: no file system, terminal or elicitation capability, so the connector
 * offers no device-code flow. A connector that refuses or fails to start is a connector failure.
 */
async function initialize(connection) {
  return await connection.request("initialize", { protocolVersion: 1, clientCapabilities: { auth: { terminal: true } },
    clientInfo: { name: "orchestra", title: "Orchestra", version: "1" } }, INITIALIZE_MS).catch((error) => {
    throw coded(error?.code === "AGENT_CONNECTOR_TIMEOUT" ? "AGENT_CONNECTOR_TIMEOUT" : "AGENT_CONNECTOR_FAILED");
  });
}

/**
 * Stop one process: close the ACP connector's input and end it after the grace period; a terminal sign-in has no
 * input, so it is ended at once (its wrapper passes the signal on to the agent's own sign-in).
 */
async function stopChild(child) {
  const exited = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("close", resolve);
  });
  if (child.stdin) {
    try { child.stdin.end(); } catch { /* the exit below is what counts */ }
    if (await Promise.race([exited.then(() => true), delay(STOP_GRACE_MS).then(() => false)])) return;
  }
  try { child.kill(); } catch { /* already gone */ }
  if (await Promise.race([exited.then(() => true), delay(STOP_GRACE_MS).then(() => false)])) return;
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
  await exited;
}

function coded(code) {
  return Object.assign(new Error(code), { code });
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}

function parseJson(line) {
  try { return JSON.parse(line); } catch { return undefined; }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
