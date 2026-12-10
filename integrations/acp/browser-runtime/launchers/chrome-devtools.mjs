/**
 * ADR-475: serve the packaged Chrome DevTools MCP on the managed launch's authenticated loopback HTTP endpoint.
 * The upstream server speaks MCP over stdio only, so each MCP session gets its own private upstream process.
 */

import { takeBearerToken, installHttpAuthentication } from "./http-auth.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const WINDOWS_ENVIRONMENT = [
  "COMSPEC",
  "PATHEXT",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "WINDIR",
];
/** Always set, whatever the manifest says: no usage reports, and no CrUX lookups that send page URLs to Google. */
export const PRIVATE_UPSTREAM_FLAGS = Object.freeze(["--no-usage-statistics", "--no-performance-crux"]);
/** Sessions one launch serves at once; each holds its own upstream process and, once used, its own browser. */
export const MAX_SESSIONS = 4;
const MAX_INITIALIZE_BYTES = 1024 * 1024;
const MAX_UPSTREAM_LINE_CHARACTERS = 64 * 1024 * 1024;
/** The upstream closes its browser and exits when its input ends, itself giving up after five seconds; then it is killed. */
const UPSTREAM_EXIT_GRACE_MS = 6_000;

/**
 * Keep only OS essentials and point every home, profile and temporary folder at the launch's own state, then switch off
 * the upstream's npm update check, usage statistics and config-file discovery in the working folder.
 */
export function upstreamEnvironment(stateRoot, inherited = process.env) {
  if (!path.isAbsolute(stateRoot)) throw new Error("CHROME_DEVTOOLS_RUNTIME_PATH_INVALID");
  const upper = new Map(Object.entries(inherited).map(([name, value]) => [name.toUpperCase(), value]));
  const temporaryRoot = path.join(stateRoot, "temp");
  const appDataRoot = path.join(stateRoot, "app-data");
  const localAppDataRoot = path.join(stateRoot, "local-app-data");
  for (const directory of [stateRoot, temporaryRoot, appDataRoot, localAppDataRoot]) mkdirSync(directory, { recursive: true });
  const environment = {};
  for (const name of WINDOWS_ENVIRONMENT) {
    const value = upper.get(name);
    if (value !== undefined) environment[name] = value;
  }
  return {
    ...environment,
    APPDATA: appDataRoot,
    HOME: stateRoot,
    LOCALAPPDATA: localAppDataRoot,
    TEMP: temporaryRoot,
    TMP: temporaryRoot,
    TMPDIR: temporaryRoot,
    USERPROFILE: stateRoot,
    CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
    CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: "1",
  };
}

/** The manifest's flags, then the private switches, then the launch's own temporary folder as a file root. */
export function upstreamArguments(entry, flags, temporaryRoot) {
  if (!path.isAbsolute(entry) || !path.isAbsolute(temporaryRoot) || !flags.every((flag) => typeof flag === "string" && !flag.includes("\0")))
    throw new Error("CHROME_DEVTOOLS_RUNTIME_ARGUMENT_INVALID");
  return [entry, ...flags, ...PRIVATE_UPSTREAM_FLAGS, "--filesystemRoot", temporaryRoot];
}

/**
 * Listen on the loopback port. A POST without a session that initializes opens a session with its own upstream process;
 * every later request names its session. Closing a session, or the server, stops its process.
 */
export async function serveChromeDevtools({ port, entry, flags, environment, transport }) {
  const { StreamableHTTPServerTransport, isInitializeRequest } = transport;
  const sessions = new Map();
  const host = `127.0.0.1:${port}`;
  const temporaryRoot = environment.TEMP;
  const argumentsForUpstream = upstreamArguments(entry, flags, temporaryRoot);

  const openSession = () => {
    const child = spawn(process.execPath, argumentsForUpstream, { env: environment, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const session = {
      child,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, session),
        enableDnsRebindingProtection: true,
        allowedHosts: [host],
      }),
      closed: false,
    };
    const exited = new Promise((resolve) => child.once("close", resolve));
    const close = () => {
      if (session.closed) return session.exited;
      session.closed = true;
      if (session.transport.sessionId !== undefined) sessions.delete(session.transport.sessionId);
      // Ending its input lets the upstream close its browser; a kill on Windows would leave the browser running.
      child.stdin.end();
      const backstop = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, UPSTREAM_EXIT_GRACE_MS);
      backstop.unref();
      void exited.then(() => clearTimeout(backstop));
      void session.transport.close().catch(() => undefined);
      return session.exited;
    };
    session.exited = exited;
    session.close = close;
    session.transport.onmessage = (message) => {
      if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    session.transport.onclose = close;
    session.transport.onerror = () => undefined;
    child.stdin.on("error", () => undefined);
    child.once("error", close);
    child.once("exit", close);
    // One JSON-RPC message per line; anything else on stdout is not a message and is dropped, never logged.
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (line.length > MAX_UPSTREAM_LINE_CHARACTERS) return close();
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      void session.transport.send(message).catch(() => undefined);
    });
    return session;
  };

  const route = async (request, response) => {
    // The transport checks the host too; checking first means a request for another host never starts a process.
    if (request.headers.host !== host) return void rpcError(response, 403, -32000, "Invalid Host header");
    if (new URL(request.url ?? "/", `http://${host}`).pathname !== "/mcp") return void plain(response, 404);
    const sessionId = request.headers["mcp-session-id"];
    if (sessionId !== undefined) {
      const session = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (session === undefined) return void rpcError(response, 404, -32001, "Session not found");
      return session.transport.handleRequest(request, response);
    }
    if (request.method !== "POST") return void rpcError(response, 400, -32000, "Bad Request: No valid session ID provided");
    const body = await readBody(request);
    if (body === undefined || !isInitializeRequest(body)) return void rpcError(response, 400, -32000, "Bad Request: No valid session ID provided");
    if (sessions.size >= MAX_SESSIONS) return void rpcError(response, 503, -32000, "Too many sessions");
    const session = openSession();
    await session.transport.start();
    await session.transport.handleRequest(request, response, body);
    if (session.transport.sessionId === undefined) session.close();
  };

  const server = createServer((request, response) => {
    route(request, response).catch(() => {
      if (!response.headersSent) plain(response, 500);
      else response.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    server,
    sessions,
    /** Stop taking requests, end every session and wait for their upstream processes, each at most its grace period. */
    async close() {
      const closing = new Promise((resolve) => server.close(() => resolve()));
      await Promise.all([...sessions.values()].map((session) => session.close()));
      server.closeAllConnections();
      await closing;
    },
  };
}

/** Consume the private launch credential and coordinates, then serve until the supervisor stops the process. */
export async function main() {
  const token = takeBearerToken();
  installHttpAuthentication(token);
  const stateRoot = path.resolve(requiredArgument(2));
  const port = Number(requiredArgument(3));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("CHROME_DEVTOOLS_RUNTIME_ARGUMENT_INVALID");
  const runtimeRoot = path.resolve(import.meta.dirname, "..", "..");
  const entry = path.join(runtimeRoot, "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js");
  // Throwaway profiles and unsaved reports from an earlier launch of this binding go before anything starts.
  rmSync(path.join(stateRoot, "temp"), { recursive: true, force: true });
  const environment = upstreamEnvironment(stateRoot);
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, environment);
  const [{ StreamableHTTPServerTransport }, { isInitializeRequest }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const served = await serveChromeDevtools({
    port, entry, flags: process.argv.slice(4), environment, transport: { StreamableHTTPServerTransport, isInitializeRequest },
  });
  const stop = () => void served.close().finally(() => process.exit(0));
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, stop);
}

/** Read at most one initialize request; anything larger or unparsable is refused before a process starts. */
function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_INITIALIZE_BYTES) {
        request.destroy();
        resolve(undefined);
      } else chunks.push(chunk);
    });
    request.once("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(undefined);
      }
    });
    request.once("error", () => resolve(undefined));
  });
}

function plain(response, status) {
  response.writeHead(status, { "Cache-Control": "no-store", "Connection": "close" });
  response.end();
}

function rpcError(response, status, code, message) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

/** Reject missing or NUL-bearing launch coordinates before path resolution. */
function requiredArgument(index) {
  const value = process.argv[index];
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error("CHROME_DEVTOOLS_RUNTIME_ARGUMENT_MISSING");
  }
  return value;
}

if (
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  await main();
}
