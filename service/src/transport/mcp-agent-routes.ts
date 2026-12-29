/** Expose project-bound MCP endpoints to authenticated agent sessions. Catalog access, per-call execution authority and desktop leases remain separate checks. */
import type { FastifyInstance } from "fastify";
import { CallToolRequestSchema, JSONRPCRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpConfiguration, McpConnection } from "../domain/index.js";
import { mcpError } from "../domain/index.js";
import type { BundledMcpInventory, BundledMcpInventoryPort, McpConnectionPort, McpRequestContext } from "../ports/index.js";
import type { McpHttpGatewayPort } from "../ports/index.js";
import type { AuthenticatedSubject } from "./auth.js";
import type { DesktopControlSupervisorPort } from "../ports/index.js";
import { registerReadStreamShutdown } from "./read-stream-shutdown.js";
import { registerLiveMcpRoutes } from "./mcp-live-routes.js";
import { recordSceneResult } from "./scene-receipts.js";

import { bundledComponentRefusal, externalComponentConnection, requireBuiltinComponent, usesDesktopControl, type DesktopMcpCall } from "./mcp-component-routing.js";

const MCP_RUNTIME_SESSION_HEADER = "x-orchestra-mcp-runtime-session";
/** Longest a desktop call waits in the queue by default; below the adapters' own MCP tool-call timeouts. ADR-327: the human may change it. */
const DESKTOP_LEASE_WAIT_MS = 45_000;
/** How long a holder keeps control after its last desktop call, so a short run of calls stays together. */
const DESKTOP_LEASE_IDLE_MS = 5_000;
/** ADR-410: how long an agent keeps a desktop it took when no limit is supplied (ADR-327 `desktopHoldMinutes`). */
const DESKTOP_HOLD_MS = 10 * 60_000;
/** ADR-410: how often Orchestra checks that the turn or attempt holding a taken desktop is still current. */
const DESKTOP_HOLD_CHECK_MS = 5_000;
/** ADR-410: what an agent can do next when take_desktop did not get the desktop. */
const DESKTOP_TAKE_NEXT: Readonly<Record<string, string>> = {
  DESKTOP_CONTROL_WAIT_TIMEOUT: "Another agent has the desktop. Call take_desktop again to keep your place, or do other work first.",
  DESKTOP_CONTROL_QUEUE_FULL: "The desktop queue is full. Do other work and try again later.",
  DESKTOP_CONTROL_WAIT_CANCELLED: "The wait was cancelled. Call take_desktop again when you need the desktop.",
  DESKTOP_CONTROL_STOPPED: "The human stopped desktop control. Take the desktop again only when your work still needs it.",
};
/** Typed desktop contention reasons and their HTTP status. */
const DESKTOP_CONTENTION = new Map([
  ["DESKTOP_CONTROL_QUEUE_FULL", 429],
  ["DESKTOP_CONTROL_WAIT_TIMEOUT", 409],
  ["DESKTOP_CONTROL_WAIT_CANCELLED", 409],
  ["DESKTOP_CONTROL_STOPPED", 409],
]);

/** Return a typed MCP error for a desktop wait that did not end in control; other errors pass through. */
function desktopContentionError(error: unknown): unknown {
  const code = error instanceof Error ? error.message : "";
  const status = DESKTOP_CONTENTION.get(code);
  return status === undefined ? error : mcpError(code, status);
}

/** ADR-410: take_desktop and release_desktop carry no arguments, and only an agent's turn or attempt may call them. */
function requireDesktopTurnRequest(request: { body: unknown; orchestraAuth: AuthenticatedSubject }): void {
  if (request.orchestraAuth.method !== "agentAttempt") throw mcpError("DESKTOP_CONTROL_AUTHORITY_REQUIRED", 403);
  const body = request.body;
  if (body === undefined || body === null) return;
  if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).length > 0) throw mcpError("DESKTOP_CONTROL_REQUEST_INVALID", 400);
}

/** Protocol steps an agent adapter performs while connecting; none of them needs the server process. */
const CONNECT_METHODS = new Set(["initialize", "notifications/initialized", "ping", "tools/list", "resources/list", "resources/templates/list", "prompts/list"]);

/** These launch failures prove only that this tool was not dispatched. Authority, configuration, shutdown and protocol failures retain their refusals. */
const BUNDLED_CALL_START_FAILURES = new Set([
  "MCP_BUNDLED_START_TIMEOUT", "MCP_BUNDLED_START_FAILED", "MCP_BUNDLED_PROCESS_EXITED",
  "MCP_BUNDLED_RUNTIME_UNAVAILABLE", "MCP_BUNDLED_SUPERVISION_UNAVAILABLE",
]);

/** Only a correlated valid tool request can receive a tool result; the SDK still validates its HTTP/protocol envelope. */
function unavailableToolCode(body: unknown, error: unknown): string | undefined {
  return error instanceof Error && BUNDLED_CALL_START_FAILURES.has(error.message) &&
    JSONRPCRequestSchema.safeParse(body).success && CallToolRequestSchema.safeParse(body).success
    ? error.message : undefined;
}

/** True when a request can be answered from the stored inventory: connection setup or a first-page tool listing. */
function answerableFromInventory(body: unknown): boolean {
  if (body === undefined) return true;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const { method, params } = body as { method?: unknown; params?: { cursor?: unknown } };
  return typeof method === "string" && CONNECT_METHODS.has(method) && params?.cursor === undefined;
}

/** Bind process cleanup to one ACP host while retaining the authenticated agent as its owner. */
function runtimeSessionId(request: { headers: Record<string, string | string[] | undefined>; orchestraAuth: AuthenticatedSubject }): string {
  const header = request.headers[MCP_RUNTIME_SESSION_HEADER];
  if (typeof header !== "string" || !/^[a-f0-9]{32}$/u.test(header))
    throw mcpError("MCP_RUNTIME_SESSION_REQUIRED", 400);
  return `${request.orchestraAuth.subjectId}:mcp:${header}`;
}

/** Register configuration and protocol routes; bundled launches and external servers converge on the same HTTP gateway. */
export function registerMcpAgentRoutes(
  server: FastifyInstance,
  dependencies: {
    configuration: (
      subject: AuthenticatedSubject,
    ) => Promise<{ configuration: McpConfiguration; projectId: string }>;
    /** Latest human-saved configuration, used only by the stable live discovery/call tools. */
    liveConfiguration?: (subject: AuthenticatedSubject) => Promise<{ configuration: McpConfiguration; projectId: string }>;
    diagnostics?: import("../ports/index.js").OperationalDiagnosticsPort;
    execution: (
      subject: AuthenticatedSubject,
      connectionId: string,
      method: string,
      params: Record<string, unknown>,
    ) => Promise<Omit<McpRequestContext, "configurationVersion">>;
    connections: McpConnectionPort;
    managed?: import("../ports/managed-mcp.js").ManagedMcpPort;
    /** ADR-254: last known bundled tool inventories, so connecting agents never wait for a launch. */
    inventory?: BundledMcpInventoryPort;
    gateway: McpHttpGatewayPort;
    desktop: {
      supervisor: DesktopControlSupervisorPort;
      /** ADR-327: the human-set wait, already kept below the tool call timeout. */
      waitMs?: () => number;
      /** ADR-410: how long a desktop taken with take_desktop stays with its agent. */
      holdMs?: () => number;
      /** How long a holder keeps control after its last Windows-MCP call; tests shorten it. */
      idleMs?: () => number;
      /** ADR-410: how often a taken desktop's turn or attempt is checked; tests shorten it. */
      holdCheckMs?: () => number;
      /** Resolve a live Manager turn or exact Task attempt into a fenced desktop owner. */
      owner: (subjectId: string) => Promise<{
        attemptId: string;
        agentId: string;
        taskTitle: string;
        validate: () => Promise<void>;
      }>;
    };
  },
) {
  const trackReadStream = registerReadStreamShutdown(server);
  /** Desktop calls from one attempt run in order, never rejected as busy by their own sibling. */
  const desktopTails = new Map<string, Promise<unknown>>();
  /**
   * Leases held across a short run of desktop calls, keyed by attempt. ADR-410: a lease the agent took with take_desktop
   * (`taken`) has no idle release; it ends on release_desktop, an ended turn or attempt, a closed host, Stop or its hold limit.
   */
  const desktopLeases = new Map<string, {
    readonly leaseEpoch: number;
    session: string | undefined;
    readonly lost: AbortController;
    renewTimer: NodeJS.Timeout;
    idleTimer?: NodeJS.Timeout;
    taken?: { readonly check: NodeJS.Timeout; readonly until: NodeJS.Timeout; readonly unlisten: () => void };
  }>();
  /** Release a held lease and stop its renewal; the supervisor hands control to the next waiter. */
  const releaseDesktopLease = async (attemptId: string) => {
    const held = desktopLeases.get(attemptId);
    if (!held) return;
    desktopLeases.delete(attemptId);
    clearInterval(held.renewTimer);
    clearTimeout(held.idleTimer);
    if (held.taken) {
      clearInterval(held.taken.check);
      clearTimeout(held.taken.until);
      held.taken.unlisten();
    }
    await dependencies.desktop.supervisor.release({ attemptId, leaseEpoch: held.leaseEpoch }).catch(() => undefined);
  };
  /** Hold a granted lease with a renewal that notices when control was lost; the caller stores it. */
  const holdDesktopLease = (attemptId: string, leaseEpoch: number, session: string | undefined) => {
    const supervisor = dependencies.desktop.supervisor;
    const lost = new AbortController();
    const renewTimer = setInterval(() => {
      void supervisor.renew({ attemptId, leaseEpoch }).then(
        (current) => { if (!current.granted || current.leaseEpoch !== leaseEpoch) lost.abort(); },
        () => lost.abort(),
      );
    }, 1000);
    renewTimer.unref?.();
    return { leaseEpoch, session, lost, renewTimer };
  };
  /** Run one attempt's desktop steps in order, so a take, a release and its Windows-MCP calls never overlap. */
  const inDesktopOrder = <T>(attemptId: string, step: () => Promise<T>): Promise<T> => {
    const run = (desktopTails.get(attemptId) ?? Promise.resolve()).catch(() => undefined).then(step);
    const tail = run.catch(() => undefined);
    desktopTails.set(attemptId, tail);
    void tail.finally(() => { if (desktopTails.get(attemptId) === tail) desktopTails.delete(attemptId); });
    return run;
  };
  /** Both the native relay and stable live tools use the same desktop queue, Stop and attempt ownership. */
  const desktopCall: DesktopMcpCall = async (subjectId, session, connectionId, signal, invoke) => {
    const owner = await dependencies.desktop.owner(subjectId);
    await owner.validate();
    // ADR-255/281: one agent controls the desktop at a time. Other agents wait
    // first-in-first-out for control instead of being told "busy"; the
    // holder keeps control across a short run of calls and gives it up
    // after DESKTOP_LEASE_IDLE_MS without a call or when its host closes.
    const attemptId = owner.attemptId;
    return await inDesktopOrder(attemptId, async () => {
      await owner.validate();
      const supervisor = dependencies.desktop.supervisor;
      let held = desktopLeases.get(attemptId);
      if (held) {
        clearTimeout(held.idleTimer);
        delete held.idleTimer;
        const renewed = await supervisor.renew({ attemptId, leaseEpoch: held.leaseEpoch });
        if (!renewed.granted) {
          await releaseDesktopLease(attemptId);
          held = undefined;
        }
      }
      if (!held) {
        const leaseRequest = { attemptId, agentId: owner.agentId, taskTitle: owner.taskTitle,
          idempotencyKey: `mcp:${connectionId}` };
        let lease;
        try {
          lease = supervisor.waitForLease
            ? await supervisor.waitForLease({ ...leaseRequest, timeoutMs: dependencies.desktop.waitMs?.() ?? DESKTOP_LEASE_WAIT_MS, ...(signal ? { signal } : {}) })
            : await supervisor.acquire(leaseRequest);
        } catch (error) {
          throw desktopContentionError(error);
        }
        if (!lease.granted || lease.leaseEpoch === undefined) throw mcpError("DESKTOP_CONTROL_BUSY", 409);
        held = holdDesktopLease(attemptId, lease.leaseEpoch, session);
        desktopLeases.set(attemptId, held);
      }
      const current = held;
      const unlisten = supervisor.onStop?.(() => current.lost.abort());
      try {
        // The turn can end while waiting in FIFO. Never dispatch its queued call.
        await owner.validate();
        return await invoke(signal ? AbortSignal.any([signal, current.lost.signal]) : current.lost.signal);
      } catch (error) {
        // A stale turn must not retain the lease during the idle grace period. ADR-410: a taken desktop is
        // checked by its own hold, so one failed call does not give it away.
        if (!current.taken) await releaseDesktopLease(attemptId);
        throw error;
      } finally {
        unlisten?.();
        if (current.lost.signal.aborted) await releaseDesktopLease(attemptId);
        else if (desktopLeases.get(attemptId) === current && !current.taken) {
          current.idleTimer = setTimeout(() => void releaseDesktopLease(attemptId), dependencies.desktop.idleMs?.() ?? DESKTOP_LEASE_IDLE_MS);
          current.idleTimer.unref?.();
        }
      }
    });
  };
  if (dependencies.liveConfiguration) registerLiveMcpRoutes(server, {
    ...dependencies, configuration: dependencies.liveConfiguration, desktopCall,
    async openBuiltin(subject, id, authority, session) {
      if (!dependencies.managed) throw mcpError("MCP_BUNDLED_RUNTIME_UNAVAILABLE", 503);
      const { projectId, configuration } = await dependencies.configuration(subject);
      if (authority.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      // Use the native host's pinned launch identity, including its checkout and project.
      // Unrelated settings edits must never fork an upstream process or invalidate a session.
      const context = { ...authority, projectId, runtimeSessionId: session, configurationVersion: configuration.version };
      const connection = await dependencies.managed.start(id, context, {
        showWindow: async () => (await currentSettings(subject, projectId, configuration))
          .bundledServers?.find(entry => entry.id === id)?.showWindow === true,
      });
      return { connection, configurationVersion: configuration.version };
    },
  });

  /** Component choices are current even when an ACP host keeps its previously discovered descriptors. */
  const currentSettings = async (subject: AuthenticatedSubject, projectId: string, snapshot: McpConfiguration) => {
    if (!dependencies.liveConfiguration) return snapshot;
    const current = await dependencies.liveConfiguration(subject);
    if (current.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
    return current.configuration;
  };
  /** Store the complete single-page tool list a started bundled server reports; failures only skip the cache. */
  const recordInventory = async (id: string, connection: McpConnection, toolsList: unknown) => {
    const list = toolsList as { tools?: unknown; nextCursor?: unknown } | undefined;
    if (!dependencies.inventory || !Array.isArray(list?.tools) || list.nextCursor !== undefined) return;
    await dependencies.inventory
      .write(id, { discovery: connection.discovery, toolsList: list as Record<string, unknown> })
      .catch(() => undefined);
  };
  server.get("/agent/v1/mcp/configuration", async (request) => {
    const { configuration, projectId } = await dependencies.configuration(request.orchestraAuth);
    const settings = await currentSettings(request.orchestraAuth, projectId, configuration);
    return {
      version: configuration.version,
      connections: [
        ...configuration.connections
          .filter((connection) => connection.enabled)
          .map((connection) => ({
            id: connection.id,
            name: `mcp_${connection.id.replaceAll(/[^A-Za-z0-9_]/gu, "_")}`,
            path: `/agent/v1/mcp/${encodeURIComponent(connection.id)}`,
            displayName: connection.discovery.name,
          })),
        ...(configuration.bundledServers ?? [])
          .filter((server) => server.enabled && !bundledComponentRefusal(settings, server.id))
          .map((server) => ({
            id: server.id,
            name: `mcp_${server.id.replaceAll(/[^A-Za-z0-9_]/gu, "_")}`,
            path: `/agent/v1/mcp/${encodeURIComponent(server.id)}`,
            displayName: server.name,
          })),
      ],
    };
  });
  server.delete("/agent/v1/mcp/configuration", async (request) => {
    await dependencies.configuration(request.orchestraAuth);
    const session = runtimeSessionId(request);
    // A closing ACP host gives up its desktop turn at once.
    for (const [attemptId, held] of desktopLeases) if (held.session === session) await releaseDesktopLease(attemptId);
    await dependencies.connections.closeSession(session);
    await dependencies.managed?.closeSession(session);
    return { closed: true };
  });
  // ADR-410: an agent that drives the desktop with its own tools takes it first, in the same queue as the bundled
  // Windows-MCP, and keeps it until it gives it back, its turn or attempt ends, its host closes, Stop, or the hold limit.
  server.post("/agent/v1/desktop/take", async (request, reply) => {
    requireDesktopTurnRequest(request);
    const owner = await dependencies.desktop.owner(request.orchestraAuth.subjectId);
    await owner.validate();
    // The Orchestra tool names its host's runtime session, so the host's closing gives the desktop up.
    const session = request.headers[MCP_RUNTIME_SESSION_HEADER] === undefined ? undefined : runtimeSessionId(request);
    const attemptId = owner.attemptId;
    const supervisor = dependencies.desktop.supervisor;
    const holdMs = dependencies.desktop.holdMs?.() ?? DESKTOP_HOLD_MS;
    const cancelled = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) cancelled.abort(); });
    const result = await inDesktopOrder(attemptId, async () => {
      let held = desktopLeases.get(attemptId);
      if (held) {
        const renewed = await supervisor.renew({ attemptId, leaseEpoch: held.leaseEpoch });
        if (!renewed.granted) {
          await releaseDesktopLease(attemptId);
          held = undefined;
        }
      }
      const alreadyTaken = held?.taken !== undefined;
      if (!held) {
        const leaseRequest = { attemptId, agentId: owner.agentId, taskTitle: owner.taskTitle, idempotencyKey: "desktop:take" };
        let lease;
        try {
          lease = supervisor.waitForLease
            ? await supervisor.waitForLease({ ...leaseRequest, timeoutMs: dependencies.desktop.waitMs?.() ?? DESKTOP_LEASE_WAIT_MS,
              signal: cancelled.signal, keepPlace: true })
            : await supervisor.acquire(leaseRequest);
        } catch (error) {
          const reasonCode = error instanceof Error ? error.message : "";
          const next = DESKTOP_TAKE_NEXT[reasonCode];
          if (next === undefined) throw error;
          return { granted: false, reasonCode, waiters: supervisor.observe().waiters, next };
        }
        if (!lease.granted || lease.leaseEpoch === undefined) {
          return { granted: false, reasonCode: "DESKTOP_CONTROL_WAIT_TIMEOUT", waiters: lease.waiters,
            next: DESKTOP_TAKE_NEXT["DESKTOP_CONTROL_WAIT_TIMEOUT"] };
        }
        // The turn can end while it waits; a stale turn never takes the desktop.
        try { await owner.validate(); } catch (error) {
          await supervisor.release({ attemptId, leaseEpoch: lease.leaseEpoch }).catch(() => undefined);
          throw error;
        }
        held = holdDesktopLease(attemptId, lease.leaseEpoch, session);
        desktopLeases.set(attemptId, held);
      }
      if (session !== undefined) held.session = session;
      if (!held.taken) {
        clearTimeout(held.idleTimer);
        delete held.idleTimer;
        const current = held;
        const end = () => { if (desktopLeases.get(attemptId) === current) void releaseDesktopLease(attemptId); };
        current.lost.signal.addEventListener("abort", end, { once: true });
        const check = setInterval(() => { void owner.validate().catch(end); }, dependencies.desktop.holdCheckMs?.() ?? DESKTOP_HOLD_CHECK_MS);
        check.unref?.();
        const until = setTimeout(end, holdMs);
        until.unref?.();
        current.taken = { check, until, unlisten: supervisor.onStop?.(() => current.lost.abort()) ?? (() => undefined) };
      }
      return { granted: true, waiters: supervisor.observe().waiters, holdSeconds: Math.round(holdMs / 1000),
        ...(alreadyTaken ? { alreadyHeld: true } : {}) };
    });
    await reply.header("Cache-Control", "no-store").send(result);
  });
  // ADR-410: give the desktop back, or give up a place kept in its queue.
  server.post("/agent/v1/desktop/release", async (request, reply) => {
    requireDesktopTurnRequest(request);
    const owner = await dependencies.desktop.owner(request.orchestraAuth.subjectId);
    const attemptId = owner.attemptId;
    const released = await inDesktopOrder(attemptId, async () => {
      if (desktopLeases.has(attemptId)) {
        await releaseDesktopLease(attemptId);
        return true;
      }
      // A place kept in the queue, or the turn it was given while the agent was away.
      return (await dependencies.desktop.supervisor.release({ attemptId }).catch(() => ({ released: false }))).released;
    });
    await reply.header("Cache-Control", "no-store").send({ released });
  });
  server.route({
    method: ["GET", "POST", "DELETE"],
    url: "/agent/v1/mcp/:connectionId",
    handler: async (request, reply) => {
      const receivedAt = performance.now();
      // GET is the MCP notification subscription; POST tool calls still drain normally.
      if (request.method === "GET" && !trackReadStream(reply.raw)) return;
      const { configuration, projectId } = await dependencies.configuration(request.orchestraAuth);
      if (reply.raw.destroyed) return;
      const id = (request.params as { connectionId: string }).connectionId;
      let connection = configuration.connections.find((entry) => entry.id === id && entry.enabled);
      const bundled = configuration.bundledServers?.find((entry) => entry.id === id && entry.enabled);
      const session = runtimeSessionId(request);
      const context: McpRequestContext = {
        projectId,
        runtimeSessionId: session,
        configurationVersion: configuration.version,
        correlationId: request.orchestraCorrelationId,
      };
      // A bundled server is a tool, not a connection prerequisite (ADR-254).
      // Connection setup and tool listing are answered from its last known
      // release inventory. A cold catalog or an actual call needs the process,
      // and a launch that fails fails that call.
      let inventory: BundledMcpInventory | undefined;
      if (!connection && bundled) {
        requireBuiltinComponent(await currentSettings(request.orchestraAuth, projectId, configuration), id);
        const execution = await dependencies.execution(request.orchestraAuth, id, "tools/list", {});
        if (execution.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
        const stored = answerableFromInventory(request.body)
          ? await dependencies.inventory?.read(id).catch(() => undefined) : undefined;
        const method = (request.body as { method?: string } | undefined)?.method;
        // Empty optional catalogs can be replayed. Never cache actual resources, prompts or call results.
        const field = method === "resources/list" ? "resources" : method === "resources/templates/list"
          ? "resourceTemplates" : method === "prompts/list" ? "prompts" : undefined;
        if (stored && (!field || stored.discovery[field] === 0)) {
          inventory = stored;
          connection = { id, url: "", enabled: true, revision: context.configurationVersion + 1, discovery: stored.discovery };
        } else {
          try {
            if (!dependencies.managed) throw mcpError("MCP_BUNDLED_RUNTIME_UNAVAILABLE");
            connection = await dependencies.managed.start(id, {
              ...context, ...execution, runtimeSessionId: session, configurationVersion: context.configurationVersion,
            }, { showWindow: async () => (await currentSettings(request.orchestraAuth, projectId, configuration))
              .bundledServers?.find(entry => entry.id === id)?.showWindow === true });
          }
          catch (error) {
            const code = request.method === "POST" ? unavailableToolCode(request.body, error) : undefined;
            if (code === undefined) throw error;
            if (reply.raw.destroyed) return;
            // ADR-362: a managed tool's startup failure is a tool result. The SDK
            // retains request identity and validates headers before per-call authority;
            // no upstream request ran and a later explicit call may start it again.
            reply.hijack();
            await dependencies.gateway.handle(request.raw, reply.raw, request.body, {
              connection: { id, discovery: { name: "Orchestra tool gateway", version: "1",
                capabilities: { tools: true, resources: false, prompts: false } } },
              context,
              execute: async (method, params) => {
                const current = await dependencies.execution(request.orchestraAuth, id, method, params);
                if (current.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
                if (method !== "tools/call") throw error;
                return { isError: true, content: [{ type: "text",
                  text: JSON.stringify({ code, delivery: "notDispatched",
                    message: "The tool did not run because its service could not start. You can call it again or continue with another tool." }) }] };
              },
            });
            return;
          }
        }
      }
      if (!connection) throw mcpError("MCP_CONNECTION_NOT_AVAILABLE", 404);
      const listedConnection = connection;
      if (reply.raw.destroyed) return;
      // SDK transport owns the response after all authentication/configuration checks.
      reply.hijack();
      await dependencies.gateway.handle(request.raw, reply.raw, request.body, {
        connection,
        context,
        execute: async (method, params, signal) => {
          const execution = await dependencies.execution(request.orchestraAuth, id, method, params);
          if (execution.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
          const boundConnection = listedConnection;
          // Recheck after any cold start. Never forward a stale native tool to a different implementation.
          const settings = await currentSettings(request.orchestraAuth, projectId, configuration);
          if (bundled) requireBuiltinComponent(settings, id);
          else if (method !== "tools/list") externalComponentConnection(settings, id, listedConnection.revision);
          if (inventory) {
            if (method === "tools/list" && params["cursor"] === undefined) return structuredClone(inventory.toolsList);
            if (method === "resources/list" && inventory.discovery.resources === 0) return { resources: [] };
            if (method === "resources/templates/list" && inventory.discovery.resourceTemplates === 0) return { resourceTemplates: [] };
            if (method === "prompts/list" && inventory.discovery.prompts === 0) return { prompts: [] };
            throw mcpError("MCP_CONNECTION_NOT_AVAILABLE", 404);
          }
          /** Forward the authorized call using the bound connection and current cancellation signal. */
          const invoke = (abort = signal) =>
            dependencies.connections.request(
              boundConnection,
              {
                ...execution,
                runtimeSessionId: context.runtimeSessionId!,
                configurationVersion: configuration.version,
              },
              method,
              params,
              abort,
              performance.now() - receivedAt,
            );
          if (bundled && method === "tools/list" && params["cursor"] === undefined) {
            const listed = await invoke();
            await recordInventory(id, boundConnection, listed);
            return listed;
          }
          if (bundled && id === "bundled:3d-creation" && method === "tools/call") {
            const result = await invoke();
            recordSceneResult(server, { ...execution, runtimeSessionId: session, configurationVersion: configuration.version }, params, result);
            return result;
          }
          if (method !== "tools/call" || !usesDesktopControl(settings, boundConnection)) return invoke();
          return desktopCall(request.orchestraAuth.subjectId, session, id, signal, async abort => {
            // Relisting, disabling or replacing a provider while this call waited must not redirect it.
            const current = await currentSettings(request.orchestraAuth, projectId, configuration);
            if (bundled) requireBuiltinComponent(current, id);
            else externalComponentConnection(current, id, listedConnection.revision,
              settings.componentProviders?.desktop === id ? "desktop" : undefined);
            return invoke(abort);
          });
        },
      });
    },
  });
}
