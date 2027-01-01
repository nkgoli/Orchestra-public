/** Own bundled MCP process lifetimes under ADR-246. MCP protocol traffic stays in McpConnectionPort; the private child pipe carries launch control only. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { BUNDLED_MCP_SERVERS, BUNDLED_MCP_WINDOW_SERVERS } from "@orchestra/schemas/wire/mcp";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, mcpError, type AdjustableLimitsPort } from "../../domain/index.js";
import { previousOwnedPath, type DataRootRelocation } from "./data-root-relocation.js";
import type {
  ManagedMcpLaunchOptions,
  ManagedMcpPort,
  McpConnectionPort,
  McpTransportConnection,
  McpRequestContext,
  OperationalDiagnosticsPort,
} from "../../ports/index.js";

type LaunchOptions = ManagedMcpLaunchOptions & { current: () => boolean };
type Running = {
  child: ChildProcessWithoutNullStreams;
  connection: McpTransportConnection;
  receipt: string;
  temporaryRoot: string;
  context: McpRequestContext;
};
/**
 * ADR-255: code-intelligence servers keep no per-agent state beyond their
 * checkout, so every ACP host session on the same Task checkout shares one
 * process (and Serena's index). Browser and desktop servers hold per-agent
 * state and always get their own process.
 */
const CHECKOUT_SHARED_SERVERS = new Set(["bundled:serena", "bundled:semgrep"]);

/** One launch per exact runtime/checkout binding. The HTTP client owns all MCP protocol work. */
export class ManagedMcpSupervisor implements ManagedMcpPort {
  private readonly running = new Map<string, Promise<Running>>();
  private readonly intentionalStops = new WeakSet<ChildProcessWithoutNullStreams>();
  /** Host sessions holding each launch; a launch stops when its last session closes. */
  private readonly holders = new Map<string, Set<string>>();
  private closed = false;
  /** Capture packaged launch coordinates and injected HTTP/diagnostic ports without starting a process. */
  constructor(
    private readonly options: {
      runtimeRoot: string;
      stateRoot: string;
      /** Native-proven data-root mapping; retained external checkouts keep their MCP key. */
      dataRootRelocation?: DataRootRelocation;
      nodeExecutable: string;
      supervisorExecutable: string | undefined;
      spawnSupervisor?: typeof spawn;
      connections: McpConnectionPort;
      diagnostics?: OperationalDiagnosticsPort;
      /** ADR-327: process startup and hidden Playwright post-action timing. */
      limits?: AdjustableLimitsPort;
    },
  ) {}

  /** Reuse one live launch per binding; a later explicit call may replace an exited process without replaying its failed call. */
  async start(id: string, context: McpRequestContext, options: ManagedMcpLaunchOptions = {}): Promise<McpTransportConnection> {
    if (this.closed) throw mcpError("MCP_BUNDLED_RUNTIME_CLOSED");
    if (
      !BUNDLED_MCP_SERVERS.some((server) => server.id === id) ||
      !context.runtimeSessionId ||
      !context.projectId
    )
      throw mcpError("MCP_BUNDLED_AUTHORITY_REQUIRED", 403);
    const shared = CHECKOUT_SHARED_SERVERS.has(id) && context.workspaceRoot !== undefined;
    const key = JSON.stringify([
      shared ? "checkout" : context.runtimeSessionId,
      id,
      context.configurationVersion,
      context.workspaceRoot,
      context.projectId,
      ...(id === "bundled:video-creation" ? [context.attemptId, context.videoInputs] : []),
      ...(id === "bundled:3d-creation" ? [context.attemptId, context.sceneInputs] : []),
    ]);
    // A host session stays bound to the launch it first used for each server.
    for (const [previous, sessions] of this.holders) {
      const server = JSON.parse(previous)[1];
      if (server === id && previous !== key && sessions.has(context.runtimeSessionId))
        throw mcpError("MCP_BUNDLED_BINDING_CHANGED", 409);
    }
    let pending = this.running.get(key);
    // A session can close while its native process starts. Never retain a transport for a revoked launch.
    const launch = { ...options, current: () => !this.closed && this.running.get(key) === pending };
    if (pending) {
      const previous = await pending;
      if (this.closed) throw mcpError("MCP_BUNDLED_RUNTIME_CLOSED");
      if (this.running.get(key) !== pending) {
        pending = this.running.get(key);
        if (!pending) throw mcpError("MCP_BUNDLED_RUNTIME_CLOSED");
      } else if (previous.child.exitCode !== null || previous.child.signalCode !== null) {
        // The failed request remains failed. A subsequent agent call gets a fresh
        // process and MCP transport generation, even within the same Task attempt.
        pending = this.relaunchAfterExit(id, context, previous, launch, shared ? key : undefined);
        this.remember(key, pending);
      }
    }
    if (!pending) {
      if (this.running.size >= 64) throw mcpError("MCP_BUNDLED_SESSION_LIMIT", 429);
      pending = this.launch(id, context, launch, shared ? key : undefined);
      this.remember(key, pending);
    }
    const holders = this.holders.get(key) ?? new Set<string>();
    holders.add(context.runtimeSessionId);
    this.holders.set(key, holders);
    const entry = await pending;
    if (this.closed || this.running.get(key) !== pending) throw mcpError("MCP_BUNDLED_RUNTIME_CLOSED");
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
      // The process exited during this call; only a later call may launch again.
      throw mcpError("MCP_BUNDLED_PROCESS_EXITED");
    }
    return structuredClone(entry.connection);
  }
  /** Publish a launch and retire its binding if startup fails. */
  private remember(key: string, pending: Promise<Running>): void {
    this.running.set(key, pending);
    void pending.catch(() => {
      if (this.running.get(key) === pending) {
        this.running.delete(key);
        this.holders.delete(key);
      }
    });
  }
  /** Clean an exited launch, then use a distinct revision so the HTTP client cannot reuse its dead transport. */
  private async relaunchAfterExit(id: string, context: McpRequestContext, previous: Running, options: LaunchOptions, sharedKey?: string): Promise<Running> {
    await rm(previous.receipt, { force: true }).catch(() => undefined);
    await this.removeTemporaryRoot(previous.temporaryRoot).catch(() => undefined);
    return this.launch(id, context, options, sharedKey, previous.connection.revision + 1);
  }
  /** Drop this session's holds before awaiting any stop, so an in-flight start cannot return a revoked server; stop launches no session still holds. */
  async closeSession(session: string): Promise<void> {
    const matches = (holder: string) => holder === session || holder.startsWith(`${session}:mcp:`);
    for (const [key, pending] of this.running) {
      const holders = this.holders.get(key);
      if (!holders || ![...holders].some(matches)) continue;
      for (const holder of [...holders]) if (matches(holder)) holders.delete(holder);
      if (holders.size > 0) continue;
      this.holders.delete(key);
      this.running.delete(key);
      await pending.then(
        (entry) => this.stop(entry),
        () => undefined,
      );
    }
  }
  /** Fence new starts, then stop all owned process trees, including launches still pending. */
  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.running.values()];
    this.running.clear();
    this.holders.clear();
    await Promise.allSettled(pending.map(async (value) => this.stop(await value)));
  }
  /** Start the packaged launcher under native supervision and require real HTTP discovery before marking it ready. */
  private async launch(id: string, context: McpRequestContext, options: LaunchOptions, sharedKey?: string, revision = context.configurationVersion + 1): Promise<Running> {
    const started = Date.now();
    // New on every launch, including recovery. It is never put in argv, receipts or diagnostics.
    const bearerToken = randomBytes(32).toString("hex");
    const runtimeAuthorization = `Bearer ${bearerToken}`;
    await this.trace(id, context, "MCP_BUNDLED_STARTING", "started");
    let child: ChildProcessWithoutNullStreams | undefined,
      receipt: string | undefined,
      temporaryRoot: string | undefined;
    try {
      const supervisor = this.options.supervisorExecutable;
      if (!supervisor || !isAbsolute(supervisor)) throw mcpError("MCP_BUNDLED_SUPERVISION_UNAVAILABLE");
      // ADR-481: browsers run hidden unless the human shows their windows; an unreadable choice keeps them hidden.
      // Only a server that opens browser windows reads the choice.
      const showBrowserWindow = BUNDLED_MCP_WINDOW_SERVERS.includes(id) && (await options.showWindow?.().catch(() => false)) === true;
      const stateRoot = join(
        this.options.stateRoot,
        createHash("sha256")
          // A checkout-shared launch keeps one state root (and index) per checkout.
          .update(sharedKey ?? JSON.stringify([context.projectId, context.runtimeSessionId, id]))
          .digest("hex"),
      );
      await mkdir(stateRoot, { recursive: true });
      const workspaceRoot = context.workspaceRoot ?? join(stateRoot, "workspace");
      if (!context.workspaceRoot) await mkdir(workspaceRoot, { recursive: true });
      // Keep native IPC temporary names short; hashed project/state paths can
      // exceed native socket limits even when ordinary file paths remain valid.
      temporaryRoot = await mkdtemp(join(tmpdir(), "orchestra-mcp-"));
      receipt = join(stateRoot, `${randomUUID()}.json`);
      const environment = { ...process.env };
      delete environment["ORCHESTRA_SERENA_PREVIOUS_HOME"];
      const previousHome = id === "bundled:serena"
        ? previousOwnedPath(stateRoot, this.options.dataRootRelocation) : undefined;
      if (previousHome !== undefined) environment["ORCHESTRA_SERENA_PREVIOUS_HOME"] = previousHome;
      child = (this.options.spawnSupervisor ?? spawn)(
        supervisor,
        [
          "--supervise-acp-runtime",
          this.options.nodeExecutable,
          join(this.options.runtimeRoot, "orchestra-runtime-host", "managed-mcp-launch.js"),
          receipt,
          String(process.pid),
        ],
        { cwd: stateRoot, env: environment, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      const launched = child;
      let ready = false;
      // Distinguish an unexpected post-readiness process exit from a deliberate
      // closeSession/close. The child and its private output never enter logs.
      launched.once("exit", () => {
        if (ready && !this.intentionalStops.has(launched))
          void this.trace(id, context, "MCP_BUNDLED_PROCESS_EXITED", "failed", undefined, "MCP_BUNDLED_PROCESS_EXITED");
      });
      // Upstream/OS output is deliberately not retained in operational records.
      launched.stderr.on("data", () => undefined);
      // The launcher waits five seconds less, so its own timeout reaches us first.
      const startTimeoutMs = limitAmount(this.options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "mcpServerStartSeconds");
      const url = await new Promise<string>((resolve, reject) => {
        let buffer = "",
          settled = false;
        /** Settle the launch handshake once even if exit, timeout and output arrive together. */
        const finish = (error?: Error, value?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value!);
        };
        const timer = setTimeout(() => finish(mcpError("MCP_BUNDLED_START_TIMEOUT")), startTimeoutMs);
        /** Collapse process/stream failures to a content-free launch error. */
        const fail = () => finish(mcpError("MCP_BUNDLED_PROCESS_EXITED"));
        launched.once("error", fail);
        launched.once("close", fail);
        for (const stream of [launched.stdin, launched.stdout, launched.stderr]) stream.on("error", fail);
        launched.stdout.on("data", (chunk) => {
          if (settled) return;
          buffer += chunk.toString("utf8");
          if (Buffer.byteLength(buffer) > 4096) return finish(mcpError("MCP_BUNDLED_START_INVALID"));
          if (!buffer.includes("\n")) return;
          try {
            const frame = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as {
              url?: string;
              error?: string;
            };
            if (frame.error)
              return finish(
                mcpError(
                  /^MCP_BUNDLED_[A-Z_]+$/u.test(frame.error) ? frame.error : "MCP_BUNDLED_START_FAILED",
                ),
              );
            const endpoint = new URL(frame.url ?? "");
            if (
              endpoint.protocol !== "http:" ||
              endpoint.hostname !== "127.0.0.1" ||
              !endpoint.port ||
              endpoint.username ||
              endpoint.password ||
              endpoint.search ||
              endpoint.hash
            )
              throw new Error();
            finish(undefined, endpoint.href);
          } catch {
            finish(mcpError("MCP_BUNDLED_START_INVALID"));
          }
        });
        launched.stdin.write(
          JSON.stringify({
            id,
            bearerToken,
            runtimeRoot: this.options.runtimeRoot,
            stateRoot,
            temporaryRoot,
            workspaceRoot,
            hasWorkspaceRoot: context.workspaceRoot !== undefined,
            ...(id === "bundled:video-creation" && context.workspaceRoot && context.videoInputs?.length
              ? { videoInputs: context.videoInputs } : {}),
            ...(id === "bundled:3d-creation" && context.workspaceRoot && context.attemptId && context.sceneInputs?.length
              ? { sceneInputs: context.sceneInputs } : {}),
            showBrowserWindow,
            ...(id === "bundled:playwright" && !showBrowserWindow
              ? { playwrightSettleMs: limitAmount(this.options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "playwrightSettleMs") } : {}),
            listenTimeoutMs: startTimeoutMs - 5_000,
          }) + "\n",
        );
      });
      // Chrome DevTools starts an upstream process per HTTP session. Reuse only the browser host’s own authenticated discovery.
      const browser = id === "bundled:playwright" || id === "bundled:chrome-devtools";
      const discovery = await this.options.connections.discover({ id, url, runtimeAuthorization }, context,
        browser && options.current() ? revision : undefined);
      const connection: McpTransportConnection = {
        runtimeAuthorization,
        id,
        url,
        enabled: true,
        revision,
        discovery,
      };
      await this.trace(id, context, "MCP_BUNDLED_READY", "succeeded", Date.now() - started, undefined, {
        discoveredToolCount: connection.discovery.tools,
        discoveredResourceCount: connection.discovery.resources,
        discoveredPromptCount: connection.discovery.prompts,
      });
      ready = true;
      return { child, receipt, temporaryRoot, connection, context };
    } catch (error) {
      if (child) await this.stopChild(child);
      if (receipt) await rm(receipt, { force: true }).catch(() => undefined);
      if (temporaryRoot) await this.removeTemporaryRoot(temporaryRoot).catch(() => undefined);
      const code =
        error instanceof Error && /^MCP_[A-Z_]+$/u.test(error.message)
          ? error.message
          : "MCP_BUNDLED_RUNTIME_UNAVAILABLE";
      await this.trace(id, context, "MCP_BUNDLED_START_FAILED", "failed", Date.now() - started, code);
      throw mcpError(code);
    }
  }
  /** Stop descendants before deleting their receipt and private temporary files. */
  private async stop(entry: Running) {
    await this.stopChild(entry.child);
    await rm(entry.receipt, { force: true }).catch(() => undefined);
    await this.removeTemporaryRoot(entry.temporaryRoot);
    await this.trace(entry.connection.id, entry.context, "MCP_BUNDLED_STOPPED", "succeeded");
  }
  /** Delete only a directly owned, mkdtemp-named child of the OS temporary directory. */
  private async removeTemporaryRoot(temporaryRoot: string) {
    const target = resolve(temporaryRoot);
    if (dirname(target) !== resolve(tmpdir()) || !/^orchestra-mcp-[A-Za-z0-9]+$/u.test(basename(target)))
      throw mcpError("MCP_BUNDLED_TEMP_INVALID");
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  /** Close the control pipe for graceful shutdown, then terminate the supervisor if it stalls. */
  private async stopChild(child: ChildProcessWithoutNullStreams) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    this.intentionalStops.add(child);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
      }, 3000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }
  /** Emit bounded identities and timings; checkout paths and upstream output never enter operational records. */
  private async trace(
    id: string,
    context: McpRequestContext,
    code: string,
    outcome: "started" | "succeeded" | "failed",
    durationMs?: number,
    reasonCode?: string,
    discoveryCounters?: Readonly<Record<string, number>>,
  ) {
    const { workspaceRoot: _workspaceRoot, videoInputs: _videoInputs, sceneInputs: _sceneInputs, configurationVersion, ...identity } = context;
    await this.options.diagnostics
      ?.record({
        ...identity,
        code,
        outcome,
        instanceId: id,
        stage: "managed-launch",
        subsystem: "toolGateway",
        severity: outcome === "failed" ? "warning" : "info",
        counters: { configurationVersion, ...discoveryCounters },
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(reasonCode === undefined ? {} : { reasonCode }),
      })
      .catch(() => undefined);
  }
}
