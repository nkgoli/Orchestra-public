/** Isolated MCP OAuth account adapter. Only ciphertext and authenticated protocol proxy traffic leave this process. */
import { createServer, type IncomingMessage } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { adjustableLimits, limitAmount, normalizeMcpUrl } from "../../domain/index.js";
import { EncryptedMcpOAuthStateStore, prepareMcpOAuthDirectory } from "./mcp-oauth-state.js";
import { McpOAuthSession } from "./mcp-oauth-session.js";
import { boundedOAuthFetch, mcpOAuthFetch, validateMcpOAuthAuthorizationUrl } from "./mcp-oauth-network.js";

/** Called only by the native materialized provider-adapter executable mode. */
export async function runMcpOAuthAdapter(_mode: "serve" | "verify", options: { baseUrl?: string; parentPid?: number; oauthLock?: string | undefined; oauthLockSha256?: string | undefined; oauthLoginMs?: number; oauthRequestMs?: number; oauthToolMs?: number }) {
  const endpoint = normalizeMcpUrl(options.baseUrl ?? "");
  const limits = adjustableLimits(() => ({ ...(options.oauthLoginMs === undefined ? {} : { mcpOAuthLoginSeconds: options.oauthLoginMs / 1000 }), ...(options.oauthRequestMs === undefined ? {} : { mcpOAuthHttpSeconds: options.oauthRequestMs / 1000 }), ...(options.oauthToolMs === undefined ? {} : { toolCallSeconds: options.oauthToolMs / 1000 }) }));
  const root = process.env["ORCHESTRA_MCP_OAUTH_STATE_ROOT"], account = process.env["ORCHESTRA_MCP_OAUTH_ACCOUNT_REF"], route = process.env["ORCHESTRA_ADAPTER_INSTANCE_ID"];
  if (!root || !account || !route || !options.parentPid || !options.oauthLock || !isAbsolute(options.oauthLock) || !/^[a-f0-9]{64}$/u.test(options.oauthLockSha256 ?? "")) throw new Error("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE");
  const bytes = await readBody(process.stdin, 4096);
  let key: Buffer;
  try {
    const envelope = JSON.parse(bytes.toString("utf8"));
    if (envelope.type !== "orchestra.mcp-oauth-key.v1" || envelope.endpointSha256 !== createHash("sha256").update(endpoint).digest("hex") || !/^[a-f0-9]{64}$/u.test(envelope.key)) throw new Error();
    key = Buffer.from(envelope.key, "hex");
  } catch { throw new Error("MCP_OAUTH_ACCOUNT_INVALID"); } finally { bytes.fill(0); }
  await prepareMcpOAuthDirectory(root);
  const hash = createHash("sha256"); for await (const chunk of createReadStream(options.oauthLock)) hash.update(chunk);
  if (hash.digest("hex") !== options.oauthLockSha256) { key.fill(0); throw new Error("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE"); }
  const lock = await accountLease(options.oauthLock, root, account).catch(error => { key.fill(0); throw error; });
  const store = new EncryptedMcpOAuthStateStore(root, account, key, endpoint, async () => {
    if (lock.exitCode !== null || lock.signalCode !== null) return;
    await new Promise<void>(resolve => { const timer = setTimeout(() => { lock.kill(); resolve(); }, 5000); lock.once("exit", () => { clearTimeout(timer); resolve(); }); lock.stdin.end(); });
  });
  const saved = await store.read().catch(async () => { await store.close(); throw new Error("MCP_OAUTH_STORE_UNAVAILABLE"); });
  let session: McpOAuthSession;
  const active = new Set<AbortController>(); let closing = false;
  const server = createServer((request, response) => {
    const finish = (status: number, body?: object) => { if (response.destroyed || response.writableEnded) return; if (!response.headersSent) response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(body === undefined ? undefined : JSON.stringify(body)); };
    void (async () => {
      const expectedHost = `127.0.0.1:${port}`;
      if (request.headers.host !== expectedHost || request.headers.origin) return finish(403);
      const url = new URL(request.url ?? "/", `http://${expectedHost}`);
      if (url.pathname === "/oauth/callback" && request.method === "GET") {
        const allowed = ["code", "state", "iss", "error", "error_description", "error_uri"];
        if ([...url.searchParams.keys()].some(name => !allowed.includes(name) || url.searchParams.getAll(name).length !== 1)) return finish(400);
        const accepted = await session.callback(url.searchParams.get("state") ?? "", url.searchParams.get("code") ?? undefined, url.searchParams.get("iss") ?? undefined, url.searchParams.has("error"));
        response.writeHead(accepted ? 200 : 400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
        response.end(accepted && session.status().status === "connected" ? "Connected to Orchestra. You can close this window." : "Sign-in was not completed. Return to Orchestra to try again."); return;
      }
      if (!equal(request.headers.authorization ?? "", `Bearer ${route}`)) return finish(401);
      if (request.url === "/shutdown" && request.method === "POST") { await close(); finish(204); return; }
      if (request.url === "/v1/oauth/status" && request.method === "GET") return finish(200, session.status());
      if (request.url === "/v1/oauth/start" && request.method === "POST") {
        const body = JSON.parse((await readBody(request, 8192)).toString());
        if (Object.keys(body).some(name => name !== "clientId") || (body.clientId !== undefined && typeof body.clientId !== "string")) return finish(400);
        // Acknowledge immediately. Discovery/registration continues in this account worker; Settings polls its flow.
        void session.start(body.clientId).catch(() => undefined);
        return finish(200, session.status());
      }
      if (request.url === "/v1/oauth/cancel" && request.method === "POST") { await session.cancel(); return finish(204); }
      if (request.url === "/v1/oauth/disconnect" && request.method === "POST") { await session.disconnect(); return finish(204); }
      if (request.url !== "/v1/mcp" || !["GET", "POST", "DELETE"].includes(request.method ?? "")) return finish(404);
      let token: string;
      try { token = await session.accessToken(); } catch (error) {
        const temporary = error instanceof Error && error.message === "MCP_OAUTH_CONNECTION_UNAVAILABLE";
        if (temporary) response.setHeader("x-orchestra-mcp-oauth", "unavailable");
        return finish(temporary ? 503 : 401, { code: temporary ? "MCP_OAUTH_CONNECTION_UNAVAILABLE" : "MCP_OAUTH_SIGN_IN_REQUIRED" });
      }
      if (response.destroyed) return;
      const body = await readBody(request, 16 * 1024 * 1024);
      if (response.destroyed) { body.fill(0); return; }
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      for (const name of ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) { const value = request.headers[name]; if (typeof value === "string") headers[name] = value; }
      const controller = new AbortController(); active.add(controller); response.once("close", () => controller.abort());
      try {
        const upstream = await mcpOAuthFetch(endpoint, limitAmount(limits, "toolCallSeconds"))(endpoint, { method: request.method!, headers, signal: controller.signal, ...(request.method === "POST" ? { body: new Uint8Array(body) } : {}) });
        if (upstream.status === 401) await session.rejectToken(token);
        const returned: Record<string, string> = { "cache-control": "no-store" };
        for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version"]) { const value = upstream.headers.get(name); if (value) returned[name] = value; }
        response.writeHead(upstream.status, returned);
        if (upstream.body) for await (const chunk of upstream.body) { if (response.destroyed) break; if (!response.write(chunk)) await new Promise<void>(resolve => { const done = () => { response.off("drain", done); response.off("close", done); resolve(); }; response.once("drain", done); response.once("close", done); }); }
        response.end();
      } finally { active.delete(controller); body.fill(0); }
    })().catch(() => finish(502, { code: "MCP_OAUTH_CONNECTION_UNAVAILABLE" }));
  });
  const close = async () => { if (closing) return; closing = true; clearInterval(monitor); for (const controller of active) controller.abort(); server.close(); if (session) await session.cancel().catch(() => undefined); try { await store.close(); } finally { setImmediate(() => server.closeAllConnections()); } };
  const monitor = setInterval(() => { try { if (options.parentPid) process.kill(options.parentPid, 0); } catch { void close(); } }, 1000); monitor.unref();
  // Losing custody is fatal to this isolated adapter, not the service or any Task.
  lock.once("exit", () => { if (!closing) process.exit(1); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(saved.redirectPort ?? 0, "127.0.0.1", resolve); }).catch(async error => { await close(); throw error; });
  const address = server.address(); if (!address || typeof address === "string") { await close(); throw new Error("MCP_OAUTH_CONNECTION_UNAVAILABLE"); }
  const port = address.port;
  try {
    if (saved.redirectPort !== port) { saved.redirectPort = port; await store.save(saved); }
    session = new McpOAuthSession({ endpoint, redirectUrl: `http://127.0.0.1:${port}/oauth/callback`, store,
    validateAuthorizationUrl: url => validateMcpOAuthAuthorizationUrl(endpoint, url, limitAmount(limits, "mcpOAuthHttpSeconds")),
    loginMs: limitAmount(limits, "mcpOAuthLoginSeconds"), probeFetch: mcpOAuthFetch(endpoint, limitAmount(limits, "mcpOAuthHttpSeconds")), fetch: boundedOAuthFetch(mcpOAuthFetch(endpoint, limitAmount(limits, "mcpOAuthHttpSeconds"))) });
    await session.load();
    process.stdout.write(`${JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "mcp", model: "mcp", port })}\n`);
  } catch { await close(); throw new Error("MCP_OAUTH_CONNECTION_UNAVAILABLE"); }
}

async function readBody(stream: IncomingMessage | NodeJS.ReadStream, maximum: number): Promise<Buffer> {
  const parts: Buffer[] = []; let length = 0;
  try { for await (const part of stream) { const bytes = Buffer.from(part); parts.push(bytes); length += bytes.length; if (length > maximum) throw new Error("MCP_OAUTH_REQUEST_LIMIT"); } return Buffer.concat(parts); }
  finally { for (const part of parts) part.fill(0); }
}
function equal(a: string, b: string): boolean { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }

/** The previous service's adapter can still be draining. Wait before readiness, inside the native 10-second handshake contract. */
async function accountLease(executable: string, root: string, account: string) {
  const deadline = Date.now() + 8000;
  while (true) {
    const child = spawn(executable, ["mcp-oauth-file-lease", root, account], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: {} });
    child.stdin.on("error", () => undefined);
    try {
      await new Promise<void>((resolve, reject) => {
        let ready = ""; const timer = setTimeout(() => { child.kill(); reject(new Error("MCP_OAUTH_ACCOUNT_BUSY")); }, Math.min(5000, Math.max(1, deadline - Date.now())));
        child.once("error", () => { clearTimeout(timer); reject(new Error("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE")); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error("MCP_OAUTH_ACCOUNT_BUSY")); });
        child.stdout.on("data", (chunk: Buffer) => { ready += chunk.toString();
          if (ready.length > 256) { clearTimeout(timer); child.kill(); reject(new Error("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE")); }
          else if (ready.includes("\n")) { clearTimeout(timer); if (ready.trim() === '{"protocol":"orchestra.mcp-oauth-lease.v1","ready":true}') resolve(); else reject(new Error("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE")); }
        });
      }); return child;
    } catch (error) {
      child.stdin.end(); child.kill();
      if (!(error instanceof Error) || error.message !== "MCP_OAUTH_ACCOUNT_BUSY" || Date.now() >= deadline) throw error;
      await delay(Math.min(250, deadline - Date.now()));
    }
  }
}
