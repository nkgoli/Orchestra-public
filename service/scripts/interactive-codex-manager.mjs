/** Run an explicitly opted-in development conversation probe against one persistent Codex app-server thread. */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_PROTOCOL_BYTES = 16 * 1024 * 1024;
const DEFAULT_TURN_TIMEOUT_MS = 120_000;

export const CONVERSATION_ONLY_MANAGER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "reply"],
  properties: {
    kind: { type: "string", enum: ["conversation"] },
    reply: { type: "string", minLength: 1, maxLength: 12_000 },
  },
};

/**
 * Development-only live contract probe for Codex app-server.
 *
 * It requests read-only execution, supplies no Orchestra command bridge and rejects
 * server-initiated client requests; the prompt asks the model to avoid tool use.
 * One child and one provider thread serve every turn so a second message proves
 * conversational continuity without changing Orchestra's production Manager schema.
 */
export class CodexManagerInteractionSession {
  #child;
  #pending = new Map();
  #terminals = new Map();
  #terminalWaiters = new Map();
  #turnMessages = new Map();
  #requestId = 0;
  #lineBuffer = "";
  #protocolBytes = 0;
  #threadId;
  #activeTurn;
  #cwd;
  #queue = Promise.resolve();
  #ready;
  #closed = false;
  #failure;

  /** Start the read-only app-server child and attach bounded protocol/error handling. */
  constructor({ program, args = [], cwd, env = process.env, spawnProcess = spawn }) {
    this.#cwd = cwd;
    this.#child = spawnProcess(
      program,
      [
        ...args,
        "--ask-for-approval",
        "never",
        "--sandbox",
        "read-only",
        "app-server",
        "--stdio",
      ],
      {
        cwd,
        env: credentialFreeEnvironment(env),
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.#child.stdout.on("data", (chunk) => this.#consume(chunk));
    this.#child.stderr.on("data", () => undefined);
    this.#child.once("error", (error) => this.#fail(error));
    this.#child.once("close", (code) => {
      if (!this.#closed) this.#fail(new Error(`CODEX_MANAGER_PROBE_EXIT_${code}`));
    });
    this.#ready = this.#initialize();
  }

  /** Serialize nonempty messages on the same session while allowing later queued sends after a rejected turn. */
  async send(message, { timeoutMs = DEFAULT_TURN_TIMEOUT_MS } = {}) {
    if (typeof message !== "string" || message.trim().length === 0) {
      throw new Error("CODEX_MANAGER_PROBE_MESSAGE_INVALID");
    }
    const queued = this.#queue.then(() => this.#send(message, timeoutMs));
    this.#queue = queued.catch(() => undefined);
    return queued;
  }

  /** End the child’s input, then request termination if it has not closed within the grace period. */
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#child.stdin.end();
    if (this.#child.exitCode !== null) return;
    await new Promise((done) => {
      const timer = setTimeout(() => {
        this.#child.kill();
        done();
      }, 2_000);
      this.#child.once("close", () => {
        clearTimeout(timer);
        done();
      });
    });
  }

  /** Initialize the protocol and start one ephemeral read-only thread for all subsequent turns. */
  async #initialize() {
    await this.#request("initialize", {
      clientInfo: {
        name: "orchestra-manager-interaction-probe",
        title: "Orchestra Manager interaction probe",
        version: "1",
      },
      capabilities: { experimentalApi: false },
    });
    await this.#notify("initialized");
    const started = await this.#request("thread/start", {
      cwd: this.#cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      serviceName: "orchestra-manager-interaction-probe",
    });
    const threadId = record(started.thread).id;
    if (typeof threadId !== "string" || threadId.length === 0) {
      throw new Error("CODEX_MANAGER_PROBE_THREAD_INVALID");
    }
    this.#threadId = threadId;
  }

  /** Start a conversation-schema turn on the existing thread, await completion and validate the final JSON reply. */
  async #send(message, timeoutMs) {
    await this.#ready;
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#closed || this.#threadId === undefined) {
      throw new Error("CODEX_MANAGER_PROBE_CLOSED");
    }
    const firstTurn = this.#activeTurn === undefined;
    const prompt = firstTurn
      ? [
          "You are the Manager in a bounded Orchestra transport test.",
          "This session is conversation-only. Do not create work, call tools, use Jira,",
          "inspect files, or operate Preview. Answer the human's message concisely.",
          `Human message: ${message}`,
        ].join("\n")
      : message;
    const started = await this.#request("turn/start", {
      threadId: this.#threadId,
      clientUserMessageId: randomUUID(),
      input: [{ type: "text", text: prompt }],
      cwd: this.#cwd,
      approvalPolicy: "never",
      outputSchema: CONVERSATION_ONLY_MANAGER_SCHEMA,
    });
    const turnId = record(started.turn).id;
    if (typeof turnId !== "string" || turnId.length === 0) {
      throw new Error("CODEX_MANAGER_PROBE_TURN_INVALID");
    }
    this.#activeTurn = { turnId };
    const terminal = await withTimeout(
      this.#waitForTerminal(turnId),
      timeoutMs,
      "CODEX_MANAGER_PROBE_TIMEOUT",
    );
    const status = record(terminal.turn).status;
    if (status !== "completed") {
      throw new Error(`CODEX_MANAGER_PROBE_TURN_${String(status).toUpperCase()}`);
    }
    const text = terminal.messages.at(-1);
    if (typeof text !== "string") {
      throw new Error("CODEX_MANAGER_PROBE_RESPONSE_MISSING");
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error("CODEX_MANAGER_PROBE_RESPONSE_INVALID", { cause: error });
    }
    if (
      record(parsed).kind !== "conversation"
      || typeof record(parsed).reply !== "string"
      || record(parsed).reply.length === 0
    ) {
      throw new Error("CODEX_MANAGER_PROBE_RESPONSE_INVALID");
    }
    return {
      kind: "conversation",
      reply: record(parsed).reply,
      sameThread: true,
    };
  }

  /** Bound cumulative protocol bytes and split child stdout into newline-delimited messages. */
  #consume(chunk) {
    this.#protocolBytes += chunk.byteLength;
    if (this.#protocolBytes > MAX_PROTOCOL_BYTES) {
      this.#fail(new Error("CODEX_MANAGER_PROBE_OUTPUT_LIMIT"));
      this.#child.kill();
      return;
    }
    this.#lineBuffer += chunk.toString("utf8");
    for (;;) {
      const newline = this.#lineBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.#lineBuffer.slice(0, newline).replace(/\r$/u, "");
      this.#lineBuffer = this.#lineBuffer.slice(newline + 1);
      if (line.trim().length > 0) this.#consumeMessage(line);
    }
  }

  /** Resolve request replies, reject server-initiated client requests and collect agent messages by terminal turn. */
  #consumeMessage(line) {
    let message;
    try {
      message = record(JSON.parse(line));
    } catch (error) {
      this.#fail(new Error("CODEX_MANAGER_PROBE_PROTOCOL_INVALID", { cause: error }));
      return;
    }
    if (typeof message.id === "number" && typeof message.method !== "string") {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (message.error === undefined) pending.resolve(record(message.result));
      else pending.reject(new Error("CODEX_MANAGER_PROBE_REQUEST_FAILED"));
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      void this.#write({
        id: message.id,
        error: { code: -32_000, message: "Interaction probe denies requests" },
      });
      return;
    }
    const params = record(message.params);
    if (message.method === "item/completed") {
      const item = record(params.item);
      if (item.type === "agentMessage" && typeof item.text === "string") {
        const turnId = typeof params.turnId === "string"
          ? params.turnId
          : this.#activeTurn?.turnId;
        if (turnId !== undefined) {
          const messages = this.#turnMessages.get(turnId) ?? [];
          messages.push(item.text);
          this.#turnMessages.set(turnId, messages);
        }
      }
      return;
    }
    if (message.method !== "turn/completed") return;
    const turn = record(params.turn);
    if (typeof turn.id !== "string") return;
    const terminal = {
      turn,
      messages: [...(this.#turnMessages.get(turn.id) ?? [])],
    };
    this.#turnMessages.delete(turn.id);
    const waiter = this.#terminalWaiters.get(turn.id);
    if (waiter === undefined) this.#terminals.set(turn.id, terminal);
    else {
      this.#terminalWaiters.delete(turn.id);
      waiter.resolve(terminal);
    }
  }

  /** Consume an already-arrived terminal event or register a waiter for that turn ID. */
  #waitForTerminal(turnId) {
    const terminal = this.#terminals.get(turnId);
    if (terminal !== undefined) {
      this.#terminals.delete(turnId);
      return Promise.resolve(terminal);
    }
    return new Promise((resolveTurn, reject) => {
      this.#terminalWaiters.set(turnId, { resolve: resolveTurn, reject });
    });
  }

  /** Track a numbered protocol request and reject its waiter if writing fails. */
  #request(method, params) {
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    const id = ++this.#requestId;
    return new Promise((resolveRequest, reject) => {
      this.#pending.set(id, { resolve: resolveRequest, reject });
      void this.#write({ id, method, params }).catch((error) => {
        this.#pending.delete(id);
        reject(error);
      });
    });
  }

  /** Send a protocol notification without creating a response waiter. */
  #notify(method) {
    return this.#write({ method });
  }

  /** Write one JSON line and wait for stdin backpressure to drain when needed. */
  async #write(value) {
    if (this.#closed || this.#child.stdin.destroyed) {
      throw new Error("CODEX_MANAGER_PROBE_CLOSED");
    }
    if (!this.#child.stdin.write(`${JSON.stringify(value)}\n`, "utf8")) {
      await new Promise((resolveDrain, reject) => {
        this.#child.stdin.once("drain", resolveDrain);
        this.#child.stdin.once("error", reject);
      });
    }
  }

  /** Retain the session failure and reject all pending requests and terminal waiters. */
  #fail(error) {
    this.#failure = error instanceof Error ? error : new Error("CODEX_MANAGER_PROBE_FAILED");
    for (const pending of this.#pending.values()) pending.reject(this.#failure);
    this.#pending.clear();
    for (const waiter of this.#terminalWaiters.values()) waiter.reject(this.#failure);
    this.#terminalWaiters.clear();
  }
}

/** Run a nonempty message sequence on one probe session and close its child in all outcomes. */
export async function runScriptedManagerInteraction({
  messages,
  cwd = process.cwd(),
  env = process.env,
  spawnProcess = spawn,
  program,
  args,
}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("CODEX_MANAGER_PROBE_MESSAGES_REQUIRED");
  }
  const command = program === undefined
    ? await resolveCodexCommand(env)
    : { program, args: args ?? [] };
  const session = new CodexManagerInteractionSession({
    ...command,
    cwd,
    env,
    spawnProcess,
  });
  try {
    const replies = [];
    for (const message of messages) replies.push(await session.send(message));
    return replies;
  } finally {
    await session.close();
  }
}

/** Require the live-interaction opt-in before running scripted messages or the interactive terminal loop. */
async function main() {
  if (process.env.ORCHESTRA_LIVE_MANAGER_INTERACTION !== "1") {
    console.error(
      "Refusing billed live interaction. Set ORCHESTRA_LIVE_MANAGER_INTERACTION=1 to opt in.",
    );
    process.exitCode = 2;
    return;
  }
  const messages = parseMessages(process.argv.slice(2));
  if (messages.length > 0) {
    const replies = await runScriptedManagerInteraction({ messages });
    for (const reply of replies) console.log(`Manager: ${reply.reply}`);
    console.log(`Persistent thread reused: ${replies.length > 1 ? "yes" : "not tested"}`);
    return;
  }

  const command = await resolveCodexCommand(process.env);
  const session = new CodexManagerInteractionSession({
    ...command,
    cwd: process.cwd(),
    env: process.env,
  });
  const input = createInterface({ input: process.stdin, output: process.stdout });
  console.log("Conversation-only Manager probe. Type exit to finish.");
  try {
    for (;;) {
      const message = await input.question("You: ");
      if (["exit", "quit"].includes(message.trim().toLowerCase())) break;
      const reply = await session.send(message);
      console.log(`Manager: ${reply.reply}`);
    }
  } finally {
    input.close();
    await session.close();
  }
}

/** Prefer an explicit executable/script, then the Windows npm installation, then the PATH command. */
async function resolveCodexCommand(env) {
  const configured = env.ORCHESTRA_CODEX_PROGRAM?.trim();
  if (configured) return commandFor(configured);
  if (process.platform === "win32" && env.APPDATA) {
    const script = join(env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    try {
      await access(script);
      return { program: process.execPath, args: [script] };
    } catch {
      // Fall through to the executable on PATH.
    }
  }
  return { program: "codex", args: [] };
}

/** Run JavaScript entry files through the current Node executable and other configured paths directly. */
function commandFor(value) {
  return value.toLowerCase().endsWith(".js")
    ? { program: process.execPath, args: [value] }
    : { program: value, args: [] };
}

/** Accept only repeated --message/text pairs for the scripted probe. */
function parseMessages(args) {
  const messages = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--message" || typeof args[index + 1] !== "string") {
      throw new Error("Usage: --message <text> [--message <text>]");
    }
    messages.push(args[index + 1]);
    index += 1;
  }
  return messages;
}

/** Remove environment entries with credential-like names; this does not scrub secrets stored under other names or on disk. */
function credentialFreeEnvironment(environment) {
  const result = {};
  for (const [key, value] of Object.entries(environment)) {
    if (
      value !== undefined
      && !/(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/iu.test(key)
    ) {
      result[key] = value;
    }
  }
  return result;
}

/** Treat only non-null, non-array objects as protocol records. */
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : {};
}

/** Bound the caller’s wait and clear its timer on settlement; expiration does not cancel the underlying turn. */
function withTimeout(promise, timeoutMs, reason) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(reason)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const invoked = process.argv[1] === undefined
  ? undefined
  : pathToFileURL(resolve(process.argv[1])).href;
if (invoked === import.meta.url) {
  await main();
}
