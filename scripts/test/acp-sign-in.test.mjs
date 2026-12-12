/** ADR-419 / FR-EXT-004 / NFR-SEC-001: Codex and Claude Code sign in and out through their own ACP connectors. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { ACCOUNT_SIGN_IN_METHODS, expectedSignInMethod, Operation, SIGN_IN_METHODS, signIn, signInMethod, signOut, supportsLogout }
  from "../../integrations/acp/runtime-host/agent-sign-in.js";

const ENTRY = resolve(import.meta.dirname, "../../integrations/acp/runtime-host/sign-in.js");
const PROTOCOL = "orchestra.acp-runtime-host.v1";

/**
 * A stand-in connector. Started without arguments it is an ACP server whose behavior FAKE_MODE picks; started with
 * arguments it is a terminal sign-in that records them and exits with FAKE_EXIT. Every message it receives and every
 * start goes to FAKE_LOG. It writes a sign-in address to its error stream, which must never reach the caller.
 */
const CONNECTOR = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n");
const args = process.argv.slice(2);
log({ start: args, noBrowser: process.env.NO_BROWSER ?? null, codexPath: process.env.CODEX_PATH ?? null,
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null });
process.stderr.write("open https://auth.example/oauth?code=SECRET-CODE\n");
if (args.length > 0) { setTimeout(() => process.exit(Number(process.env.FAKE_EXIT ?? 0)), 20); }
else {
  const mode = process.env.FAKE_MODE;
  if (mode === "exit") process.exit(3);
  if (process.env.FAKE_PID) writeFileSync(process.env.FAKE_PID, String(process.pid));
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const methods = mode === "unavailable" ? [{ id: "api-key", name: "API key" }] : mode === "claude"
    ? [{ id: "claude-ai-login", name: "Claude", type: "terminal", args: ["--cli", "auth", "login", "--claudeai"] },
       { id: "console-login", name: "Console", type: "terminal", args: ["--cli", "auth", "login", "--console"] }]
    : mode === "claude-env" ? [{ id: "claude-ai-login", name: "Claude", type: "terminal", args: ["--cli"], env: { X: "1" } }]
    : mode === "claude-shell" ? [{ id: "claude-ai-login", name: "Claude", type: "terminal", args: ["--cli; rm -rf /"] }]
    : [{ id: "api-key", name: "API key" }, { id: "chat-gpt", name: "ChatGPT" }];
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    log({ received: message });
    if (message.method === "initialize") {
      send({ id: message.id, result: { protocolVersion: 1, authMethods: methods,
        agentCapabilities: mode === "no-logout" ? {} : { auth: { logout: {} } } } });
    } else if (message.method === "authenticate") {
      send({ method: "_auth/status_update", params: { status: "signing in" } });
      send({ id: "agent-1", method: "session/request_permission", params: {} });
      if (mode === "hang") return;
      setTimeout(() => send(mode === "refuse" ? { id: message.id, error: { code: -32602, message: "SECRET-CODE refused" } }
        : { id: message.id, result: {} }), 20);
    } else if (message.method === "logout") {
      send(mode === "refuse" ? { id: message.id, error: { code: -32603, message: "SECRET-CODE" } } : { id: message.id, result: {} });
    }
  });
}
`;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "orchestra-sign-in-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const connector = join(directory, "connector.mjs");
  await writeFile(connector, CONNECTOR, "utf8");
  const logFile = join(directory, "log.jsonl");
  const entries = async () => (await readFile(logFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { directory, connector, logFile, entries,
    environment: (extra = {}) => ({ ...process.env, NO_BROWSER: "1", FAKE_LOG: logFile, ...extra }) };
}

test("ADR-419: only each agent's own method is used; a terminal method needs plain arguments and no environment", () => {
  assert.deepEqual(SIGN_IN_METHODS, { codex: { id: "chat-gpt", type: "agent" }, claude: { id: "claude-ai-login", type: "terminal" } });
  assert.deepEqual(signInMethod("codex", [{ id: "api-key" }, { id: "chat-gpt", name: "ChatGPT" }]), { kind: "agent", methodId: "chat-gpt" });
  assert.deepEqual(signInMethod("codex", [{ id: "chat-gpt", type: "agent" }]), { kind: "agent", methodId: "chat-gpt" });
  assert.equal(signInMethod("codex", [{ id: "chat-gpt", type: "terminal", args: [] }]), undefined, "a changed method type is not used");
  assert.equal(signInMethod("codex", [{ id: "chat-gpt-device-code" }, { id: "api-key" }]), undefined);
  assert.deepEqual(signInMethod("claude", [{ id: "claude-ai-login", type: "terminal", args: ["--cli", "auth", "login", "--claudeai"] }]),
    { kind: "terminal", args: ["--cli", "auth", "login", "--claudeai"] });
  assert.equal(signInMethod("claude", [{ id: "claude-ai-login", type: "terminal", args: ["--cli"], env: { CLAUDE_X: "1" } }]), undefined);
  assert.deepEqual(signInMethod("claude", [{ id: "claude-ai-login", type: "terminal", args: ["--cli"], env: {} }]), { kind: "terminal", args: ["--cli"] });
  for (const args of [["--cli; rm"], ["auth login"], ["$(x)"], ["a\nb"], Array.from({ length: 17 }, () => "x"), "--cli"]) {
    assert.equal(signInMethod("claude", [{ id: "claude-ai-login", type: "terminal", args }]), undefined, JSON.stringify(args));
  }
  assert.equal(signInMethod("claude", [{ id: "claude-ai-login" }]), undefined, "Claude's method is a terminal method");
  assert.equal(signInMethod("copilot", [{ id: "chat-gpt" }]), undefined);
  assert.equal(signInMethod("codex", undefined), undefined);
  assert.equal(supportsLogout({ agentCapabilities: { auth: { logout: {} } } }), true);
  for (const value of [{}, { agentCapabilities: {} }, { agentCapabilities: { auth: {} } }, { agentCapabilities: { auth: { logout: null } } }, null]) {
    assert.equal(supportsLogout(value), false);
  }
});

test("ADR-419: Codex signs in with ACP authenticate; requests to Orchestra are refused and the connector's output stays inside", async (t) => {
  const { connector, environment, entries } = await fixture(t);
  assert.deepEqual(await signIn({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "codex" }) }), { state: "signedIn" });
  const log = await entries();
  const received = log.filter((entry) => entry.received).map((entry) => entry.received);
  assert.deepEqual(received.map((message) => message.method ?? "response"), ["initialize", "authenticate", "response"]);
  assert.deepEqual(received[0].params.clientCapabilities, { auth: { terminal: true } }, "no file system, terminal or elicitation");
  assert.deepEqual(received[1].params, { methodId: "chat-gpt" });
  assert.deepEqual(received[2], { jsonrpc: "2.0", id: "agent-1", error: { code: -32601, message: "Method not found" } });
});

test("ADR-419: Claude Code signs in by running its connector with exactly the advertised terminal arguments", async (t) => {
  const { connector, environment, entries } = await fixture(t);
  assert.deepEqual(await signIn({ agent: "claude", adapterEntry: connector, environment: environment({ FAKE_MODE: "claude" }) }), { state: "signedIn" });
  const starts = (await entries()).filter((entry) => entry.start).map((entry) => entry.start);
  assert.deepEqual(starts, [[], ["--cli", "auth", "login", "--claudeai"]], "the ACP server once, then the terminal method; never Console");
  await assert.rejects(signIn({ agent: "claude", adapterEntry: connector, environment: environment({ FAKE_MODE: "claude", FAKE_EXIT: "1" }) }),
    { code: "AGENT_SIGN_IN_FAILED" });
  for (const mode of ["claude-env", "claude-shell"]) {
    await assert.rejects(signIn({ agent: "claude", adapterEntry: connector, environment: environment({ FAKE_MODE: mode }) }),
      { code: "AGENT_SIGN_IN_UNAVAILABLE" }, mode);
  }
});

test("ADR-419: an unadvertised method, a refused sign-in and a connector that exits give bounded codes", async (t) => {
  const { connector, environment } = await fixture(t);
  await assert.rejects(signIn({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "unavailable" }) }),
    (error) => error.code === "AGENT_SIGN_IN_UNAVAILABLE" && !error.message.includes("SECRET"));
  await assert.rejects(signIn({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "refuse" }) }),
    (error) => error.code === "AGENT_SIGN_IN_FAILED" && !error.message.includes("SECRET"));
  await assert.rejects(signIn({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "exit" }) }),
    { code: "AGENT_CONNECTOR_FAILED" });
  await assert.rejects(signIn({ agent: "codex", adapterEntry: join(connector, "missing.mjs"), environment: environment({ FAKE_MODE: "codex" }) }),
    { code: "AGENT_CONNECTOR_FAILED" });
});

test("ADR-419: sign-out is the connector's ACP logout, when it advertises one", async (t) => {
  const { connector, environment, entries } = await fixture(t);
  assert.deepEqual(await signOut({ agent: "claude", adapterEntry: connector, environment: environment({ FAKE_MODE: "claude" }) }), { state: "signedOut" });
  assert.deepEqual((await entries()).filter((entry) => entry.received).map((entry) => entry.received.method), ["initialize", "logout"]);
  await assert.rejects(signOut({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "no-logout" }) }),
    { code: "AGENT_SIGN_OUT_UNAVAILABLE" });
  await assert.rejects(signOut({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "refuse" }) }),
    (error) => error.code === "AGENT_SIGN_OUT_FAILED" && !error.message.includes("SECRET"));
  await assert.rejects(signOut({ agent: "muse", adapterEntry: connector, environment: environment() }), { code: "AGENT_SIGN_OUT_UNAVAILABLE" });
});

test("ADR-419: stopping a waiting sign-in ends the connector and reports a cancelled sign-in", async (t) => {
  const { connector, environment, directory } = await fixture(t);
  const pidFile = join(directory, "pid");
  const operation = new Operation();
  const pending = signIn({ agent: "codex", adapterEntry: connector, environment: environment({ FAKE_MODE: "hang", FAKE_PID: pidFile }), operation });
  const pid = await waitFor(async () => Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined);
  await new Promise((done) => setTimeout(done, 100));
  await operation.stop();
  await assert.rejects(pending, { code: "AGENT_SIGN_IN_CANCELLED" });
  assert.equal(alive(pid), false, "the connector process is gone");
});

test("ADR-419: the sign-in entry serves the host protocol, removes NO_BROWSER, starts Codex through its launcher and answers only codes", async (t) => {
  const { connector, logFile, entries, directory } = await fixture(t);
  const host = startEntry({ ORCHESTRA_ACP_AGENT: "codex", ORCHESTRA_ACP_ADAPTER_ENTRY: connector,
    ORCHESTRA_ACP_STATE_DIR: join(directory, "state"), FAKE_MODE: "codex", FAKE_LOG: logFile, NO_BROWSER: "1" });
  t.after(() => host.child.kill());
  assert.deepEqual(await host.request("health"), { ok: true, result: { ready: true } });
  assert.deepEqual(await host.request("auth.signIn"), { ok: true, result: { state: "signedIn" } });
  assert.deepEqual(await host.request("auth.typo"), { ok: false, error: { code: "METHOD_UNSUPPORTED", retryable: false } });
  const [start] = (await entries()).filter((entry) => entry.start);
  assert.equal(start.noBrowser, null, "the connector may open the system browser");
  assert.ok(start.codexPath.startsWith(join(directory, "state")), "codex-acp starts Codex through the stand-in launcher");
  assert.equal((await stat(start.codexPath)).isFile(), true);
  assert.equal(host.output().includes("SECRET"), false, "the sign-in address never reaches the protocol");
  assert.deepEqual(await host.request("shutdown"), { ok: true, result: { closing: true } });
  assert.equal(await host.exited, 0);
});

test("ADR-419: shutdown during a sign-in ends the entry and its connector; a second operation is refused while one runs", async (t) => {
  const { connector, logFile, directory } = await fixture(t);
  const pidFile = join(directory, "pid");
  const host = startEntry({ ORCHESTRA_ACP_AGENT: "codex", ORCHESTRA_ACP_ADAPTER_ENTRY: connector,
    ORCHESTRA_ACP_STATE_DIR: join(directory, "state"), FAKE_MODE: "hang", FAKE_LOG: logFile, FAKE_PID: pidFile });
  t.after(() => host.child.kill());
  const waiting = host.request("auth.signIn");
  const pid = await waitFor(async () => Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined);
  assert.deepEqual(await host.request("auth.signOut"), { ok: false, error: { code: "AGENT_SIGN_IN_BUSY", retryable: false } });
  host.child.stdin.end();
  assert.equal(await host.exited, 0);
  assert.equal(alive(pid), false);
  void waiting.catch(() => undefined);
  const unconfigured = startEntry({ ORCHESTRA_ACP_AGENT: "muse", ORCHESTRA_ACP_ADAPTER_ENTRY: connector, ORCHESTRA_ACP_STATE_DIR: directory });
  t.after(() => unconfigured.child.kill());
  assert.deepEqual(await unconfigured.request("health"), { ok: true, result: { ready: false } });
  assert.deepEqual(await unconfigured.request("auth.signIn"), { ok: false, error: { code: "AGENT_SIGN_IN_CONFIGURATION_INVALID", retryable: false } });
  unconfigured.child.stdin.end();
  assert.equal(await unconfigured.exited, 0);
});

test("ADR-496: the Anthropic API account signs in with Claude Code's Console method in its own folder; nothing else has one", async (t) => {
  assert.deepEqual(ACCOUNT_SIGN_IN_METHODS, { claude: { anthropicApi: { id: "console-login", type: "terminal" } } });
  assert.equal(expectedSignInMethod("codex", "anthropicApi"), undefined);
  assert.equal(expectedSignInMethod("claude", "bedrock"), undefined);
  assert.equal(expectedSignInMethod("claude", "toString"), undefined, "no inherited names");
  assert.deepEqual(expectedSignInMethod("claude", undefined), SIGN_IN_METHODS.claude, "without an account, the usual sign-in");
  const methods = [{ id: "claude-ai-login", type: "terminal", args: ["--cli", "auth", "login", "--claudeai"] },
    { id: "console-login", type: "terminal", args: ["--cli", "auth", "login", "--console"] }];
  assert.deepEqual(signInMethod("claude", methods, "anthropicApi"), { kind: "terminal", args: ["--cli", "auth", "login", "--console"] });
  assert.equal(signInMethod("claude", [methods[0]], "anthropicApi"), undefined, "no Console method, no API sign-in");

  const { connector, environment, entries, logFile, directory } = await fixture(t);
  const folder = join(directory, "claude-accounts", "anthropic-api");
  assert.deepEqual(await signIn({ agent: "claude", account: "anthropicApi", adapterEntry: connector,
    environment: environment({ FAKE_MODE: "claude", CLAUDE_CONFIG_DIR: folder }) }), { state: "signedIn" });
  const starts = (await entries()).filter((entry) => entry.start);
  assert.deepEqual(starts.map((entry) => entry.start), [[], ["--cli", "auth", "login", "--console"]]);
  assert.deepEqual(starts.map((entry) => entry.configDir), [folder, folder], "both runs use the account's own folder");
  await assert.rejects(signIn({ agent: "codex", account: "anthropicApi", adapterEntry: connector, environment: environment({ FAKE_MODE: "codex" }) }),
    { code: "AGENT_SIGN_IN_UNAVAILABLE" });
  await assert.rejects(signOut({ agent: "codex", account: "anthropicApi", adapterEntry: connector, environment: environment({ FAKE_MODE: "codex" }) }),
    { code: "AGENT_SIGN_OUT_UNAVAILABLE" });

  const misplaced = startEntry({ ORCHESTRA_ACP_AGENT: "claude", ORCHESTRA_ACP_ADAPTER_ENTRY: connector,
    ORCHESTRA_ACP_STATE_DIR: join(directory, "state"), ORCHESTRA_ACP_SIGN_IN_ACCOUNT: "anthropicApi", CLAUDE_CONFIG_DIR: "relative",
    FAKE_MODE: "claude", FAKE_LOG: logFile });
  t.after(() => misplaced.child.kill());
  assert.deepEqual(await misplaced.request("health"), { ok: true, result: { ready: false } }, "the account's folder must be exact");
  misplaced.child.stdin.end();
  assert.equal(await misplaced.exited, 0);
  const host = startEntry({ ORCHESTRA_ACP_AGENT: "claude", ORCHESTRA_ACP_ADAPTER_ENTRY: connector,
    ORCHESTRA_ACP_STATE_DIR: join(directory, "state"), ORCHESTRA_ACP_SIGN_IN_ACCOUNT: "anthropicApi", CLAUDE_CONFIG_DIR: folder,
    FAKE_MODE: "claude", FAKE_LOG: logFile });
  t.after(() => host.child.kill());
  assert.deepEqual(await host.request("health"), { ok: true, result: { ready: true } });
  assert.deepEqual(await host.request("auth.signIn"), { ok: true, result: { state: "signedIn" } });
  assert.deepEqual((await entries()).filter((entry) => entry.start).at(-1).start, ["--cli", "auth", "login", "--console"]);
  host.child.stdin.end();
  assert.equal(await host.exited, 0);
});

function startEntry(environment) {
  const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, ...environment }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let output = "", next = 0;
  child.stderr.on("data", (chunk) => { output += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    output += line;
    const frame = JSON.parse(line);
    assert.equal(frame.protocolVersion, PROTOCOL);
    pending.get(frame.id)?.({ ok: frame.ok, ...(frame.ok ? { result: frame.result } : { error: frame.error }) });
  });
  return {
    child,
    exited: new Promise((done) => child.once("close", (code) => done(code))),
    output: () => output,
    request(method) {
      const id = `r${next++}`;
      return new Promise((done) => {
        pending.set(id, done);
        child.stdin.write(`${JSON.stringify({ protocolVersion: PROTOCOL, kind: "request", id, method, params: {} })}\n`);
      });
    },
  };
}

async function waitFor(read) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error("timed out");
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
