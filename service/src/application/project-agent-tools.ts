/**
 * ADR-346/P10TOOLCALLS-01: the agents' own tool calls and which of their own MCP servers a project allows. The blocked
 * list is one versioned record the human changes. The servers a project's agents have used are a second record, written
 * once per newly seen server. A Task's calls are read from that Task's tool activity, never from the project's history.
 */
import {
  EMPTY_PROJECT_AGENT_TOOLS,
  MCP_SERVER_NAME,
  PROJECT_AGENT_TOOL_LIMITS,
  parseProjectAgentToolSettings,
  type ActorRef,
  type JsonObject,
  type ProjectAgentToolSettings,
} from "../domain/index.js";
import type { EventStorePort } from "../ports/index.js";
import { AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA, TASK_TOOL_ACTIVITY_RUN_PREFIX } from "./agent-public-activity-service.js";

export const PROJECT_AGENT_TOOLS_EVENT_SCHEMA = "orchestra.agent-tools.settings.v1";
export const PROJECT_AGENT_TOOLS_AGGREGATE_TYPE = "project_agent_tools";
export const PROJECT_AGENT_TOOL_SERVERS_EVENT_SCHEMA = "orchestra.agent-tools.servers.v1";
export const PROJECT_AGENT_TOOL_SERVERS_AGGREGATE_TYPE = "project_agent_tool_servers";

/** At most this many of a Task's tool events are read, newest last; more is shown as cut off. */
const TASK_TOOL_EVENTS_LIMIT = 4_000;
/** At most this many server and tool pairs are listed for one Task. */
const TASK_TOOL_CALLS_LIMIT = 100;

/** A server the project's agents have used, from their own configuration, connectors or plugins. */
export interface ProjectAgentToolServer {
  readonly name: string;
  readonly firstSeenAt: string;
}

/** The project's servers as Settings lists them: every seen server and every blocked name. */
export interface ProjectAgentToolsView {
  readonly version: number;
  readonly blocked: readonly string[];
  readonly servers: readonly { readonly name: string; readonly firstSeenAt?: string; readonly blocked: boolean }[];
}

/** One server and tool a Task's agent called, with how often and how the latest call went. */
export interface TaskAgentToolCall {
  readonly server: string;
  readonly tool: string;
  readonly calls: number;
  readonly failed: number;
  readonly lastAt: string;
  readonly lastOutcome: "running" | "succeeded" | "failed";
  readonly lastReasonCode?: string;
  /** The project blocks this server now. */
  readonly blocked: boolean;
}

/** One Task's calls to the agents' own servers, most recent first. */
export interface TaskAgentToolCallsView {
  readonly workItemId: string;
  readonly calls: readonly TaskAgentToolCall[];
  /** The Task has more tool activity than one read covers, or more pairs than are listed. */
  readonly truncated: boolean;
}

/** Keep the blocked list versioned, learn the servers the agents use, and read one Task's own-server calls. */
export class ProjectAgentToolService {
  private readonly seen = new Map<string, { readonly version: number; readonly servers: readonly ProjectAgentToolServer[] }>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly dependencies: {
    readonly tenantId: string;
    readonly events: EventStorePort;
    readonly now: () => string;
    readonly createId: () => string;
    readonly digest: (input: string) => string;
  }) {}

  /** The project's blocked list with the record version a change must name. */
  async settings(projectId: string): Promise<{ readonly version: number; readonly settings: ProjectAgentToolSettings }> {
    const [latest] = await this.dependencies.events.loadAggregate({ tenantId: this.dependencies.tenantId,
      aggregateType: PROJECT_AGENT_TOOLS_AGGREGATE_TYPE, aggregateId: this.key("project-agent-tools:", projectId), limit: 1 });
    if (latest === undefined) return { version: 0, settings: EMPTY_PROJECT_AGENT_TOOLS };
    return { version: latest.aggregate.sequence, settings: parseProjectAgentToolSettings(latest.payload["settings"]) };
  }

  /** The servers a Task's runtime starts without; nothing when the list cannot be read. */
  async blocked(projectId: string): Promise<readonly string[]> {
    return (await this.settings(projectId)).settings.blocked;
  }

  /** Replace the blocked list under the version fence; only a human command reaches this. */
  async update(projectId: string, command: { readonly actor: ActorRef; readonly correlationId: string; readonly idempotencyKey: string;
    readonly expectedVersion: number; readonly blocked: unknown }): Promise<ProjectAgentToolsView> {
    const settings = parseProjectAgentToolSettings({ blocked: command.blocked });
    const result = await this.dependencies.events.append({
      idempotencyKey: command.idempotencyKey, expectedVersion: command.expectedVersion,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify([projectId, command.expectedVersion, settings])),
      event: { id: this.dependencies.createId(), schema: PROJECT_AGENT_TOOLS_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
        aggregateType: PROJECT_AGENT_TOOLS_AGGREGATE_TYPE, aggregateId: this.key("project-agent-tools:", projectId), projectId,
        occurredAt: this.dependencies.now(), actor: command.actor, correlationId: command.correlationId,
        classification: ["internal"], payload: { settings } as unknown as JsonObject },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") {
      throw Object.assign(new Error("AGENT_TOOLS_CHANGED"), { statusCode: 409, orchestraReasonCode: "AGENT_TOOLS_CHANGED" });
    }
    return this.view(projectId);
  }

  /** Every seen server and every blocked name, seen ones first in the order they were first used. */
  async view(projectId: string): Promise<ProjectAgentToolsView> {
    const [{ version, settings }, servers] = await Promise.all([this.settings(projectId), this.servers(projectId)]);
    const blocked = new Set(settings.blocked);
    return { version, blocked: settings.blocked, servers: [
      ...servers.map(server => ({ name: server.name, firstSeenAt: server.firstSeenAt, blocked: blocked.has(server.name) })),
      ...settings.blocked.filter(name => !servers.some(server => server.name === name)).map(name => ({ name, blocked: true })),
    ] };
  }

  /** The servers the project's agents have used. */
  async servers(projectId: string): Promise<readonly ProjectAgentToolServer[]> {
    return (await this.loadSeen(projectId)).servers;
  }

  /**
   * Remember a server the first time the project's agents use it. One write per new server; a project keeps at most
   * the limit's worth, and a call that cannot be recorded never affects the Task.
   */
  observe(projectId: string, server: string, observedAt: string): Promise<void> {
    if (!MCP_SERVER_NAME.test(server)) return Promise.resolve();
    const run = (this.queues.get(projectId) ?? Promise.resolve()).then(() => this.record(projectId, server, observedAt)).catch(() => undefined);
    this.queues.set(projectId, run);
    void run.finally(() => { if (this.queues.get(projectId) === run) this.queues.delete(projectId); });
    return run;
  }

  /** One Task's calls to the agents' own servers, grouped by server and tool, most recent first. */
  async taskCalls(projectId: string, workItemId: string): Promise<TaskAgentToolCallsView> {
    const { settings } = await this.settings(projectId);
    const blocked = new Set(settings.blocked);
    const started = new Map<string, { readonly group: string; readonly at: string }>();
    const groups = new Map<string, { server: string; tool: string; calls: number; failed: number; lastAt: string;
      lastCall: string; lastOutcome: TaskAgentToolCall["lastOutcome"]; lastReasonCode?: string }>();
    let read = 0;
    let after: string | undefined;
    let truncated = false;
    for (;;) {
      const page = await this.dependencies.events.readRunFeed({ tenantId: this.dependencies.tenantId,
        runId: TASK_TOOL_ACTIVITY_RUN_PREFIX + workItemId, limit: 500, ...(after === undefined ? {} : { after }) });
      for (const event of page.events) {
        if (event.schema !== AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA || event.projectFeed?.projectId !== projectId) continue;
        const payload = event.payload as Record<string, unknown>;
        if (payload["workItemId"] !== workItemId) continue;
        const call = [payload["agentId"], payload["sessionId"], payload["inputId"], payload["toolCallId"]].map(String).join("\0");
        const at = typeof payload["observedAt"] === "string" ? payload["observedAt"] : event.recordedAt;
        if (payload["kind"] === "toolStarted" && payload["toolSource"] === "agent") {
          const server = payload["mcpServerName"], tool = payload["toolName"];
          if (typeof server !== "string" || typeof tool !== "string") continue;
          const key = `${server}\0${tool}`;
          const group = groups.get(key) ?? { server, tool, calls: 0, failed: 0, lastAt: at, lastCall: call, lastOutcome: "running" };
          group.calls += 1;
          if (at >= group.lastAt) Object.assign(group, { lastAt: at, lastCall: call, lastOutcome: "running" as const, lastReasonCode: undefined });
          groups.set(key, group);
          started.set(call, { group: key, at });
        } else if (payload["kind"] === "toolCompleted" && started.has(call)) {
          const group = groups.get(started.get(call)!.group)!;
          const failed = payload["outcome"] === "failed";
          if (failed) group.failed += 1;
          if (group.lastCall === call) {
            group.lastOutcome = failed ? "failed" : "succeeded";
            const failure = payload["failure"] as { readonly reasonCode?: unknown } | undefined;
            const reason = failed && typeof failure?.reasonCode === "string" ? failure.reasonCode : undefined;
            if (reason !== undefined) group.lastReasonCode = reason; else delete group.lastReasonCode;
          }
          started.delete(call);
        }
      }
      read += page.events.length;
      if (page.nextAfter === undefined || page.events.length < 500) break;
      if (read >= TASK_TOOL_EVENTS_LIMIT) { truncated = true; break; }
      after = page.nextAfter;
    }
    const calls = [...groups.values()].sort((left, right) => right.lastAt.localeCompare(left.lastAt));
    return { workItemId, truncated: truncated || calls.length > TASK_TOOL_CALLS_LIMIT,
      calls: calls.slice(0, TASK_TOOL_CALLS_LIMIT).map(({ lastCall: _lastCall, lastReasonCode, ...group }) => ({ ...group,
        ...(lastReasonCode === undefined ? {} : { lastReasonCode }), blocked: blocked.has(group.server) })) };
  }

  /** Add one newly seen server under the record's version, reading again once if another writer moved it. */
  private async record(projectId: string, server: string, observedAt: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const known = await this.loadSeen(projectId, attempt > 0);
      if (known.servers.some(entry => entry.name === server) || known.servers.length >= PROJECT_AGENT_TOOL_LIMITS.servers) return;
      const servers = [...known.servers, { name: server, firstSeenAt: observedAt }];
      const version = known.version + 1;
      const result = await this.dependencies.events.append({ expectedVersion: known.version,
        idempotencyKey: `${this.key("project-agent-tool-servers:", projectId)}:${version}`,
        idempotencyFingerprint: this.dependencies.digest(JSON.stringify([projectId, servers])),
        event: { id: this.dependencies.createId(), schema: PROJECT_AGENT_TOOL_SERVERS_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
          aggregateType: PROJECT_AGENT_TOOL_SERVERS_AGGREGATE_TYPE, aggregateId: this.key("project-agent-tool-servers:", projectId),
          projectId, occurredAt: this.dependencies.now(), actor: { kind: "service", id: "orchestra-sidecar" },
          correlationId: `agent-tool-server:${projectId}`, classification: ["internal"], payload: { servers } as unknown as JsonObject } });
      if (result.status === "appended" || result.status === "deduplicated") {
        this.seen.set(projectId, { version, servers });
        return;
      }
    }
  }

  /** The seen-servers record, cached after the first read. */
  private async loadSeen(projectId: string, fresh = false): Promise<{ readonly version: number; readonly servers: readonly ProjectAgentToolServer[] }> {
    const cached = this.seen.get(projectId);
    if (cached !== undefined && !fresh) return cached;
    const [latest] = await this.dependencies.events.loadAggregate({ tenantId: this.dependencies.tenantId,
      aggregateType: PROJECT_AGENT_TOOL_SERVERS_AGGREGATE_TYPE, aggregateId: this.key("project-agent-tool-servers:", projectId), limit: 1 });
    const raw = latest?.payload["servers"];
    const servers = Array.isArray(raw) ? raw.flatMap((entry: unknown) => {
      const value = entry as { readonly name?: unknown; readonly firstSeenAt?: unknown } | null;
      return typeof value?.name === "string" && MCP_SERVER_NAME.test(value.name) && typeof value.firstSeenAt === "string"
        ? [{ name: value.name, firstSeenAt: value.firstSeenAt }] : [];
    }) : [];
    const known = { version: latest?.aggregate.sequence ?? 0, servers };
    this.seen.set(projectId, known);
    return known;
  }

  private key(prefix: string, projectId: string): string { return prefix + this.dependencies.digest(projectId); }
}
