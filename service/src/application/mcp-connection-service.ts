/** Persist the human MCP registry using mcp-configuration.v1.schema.json. Project snapshots are owned by McpProjectBindings, not changed by Settings mutations. */
import { MCP_COMPONENTS, isMcpComponentProvider, type McpComponentId } from "@orchestra/schemas/wire/mcp";
import {
  parseMcpConfiguration,
  mcpError,
  normalizeMcpUrl,
  validateMcpCredential,
  validateMcpAuthentication,
  type McpConfiguration,
  type McpConnection,
  type McpCredentialReference,
  type McpOAuthAuthentication,
} from "../domain/index.js";
import type { JsonObject } from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";
import type { McpConnectionPort } from "../ports/index.js";

export interface McpAuthority {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly correlationId: string;
}
export interface McpCommand {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}
/** Lifecycle changes for one saved connection or bundled server; the window actions apply to bundled browsers only (ADR-481). */
export type McpChangeAction = "enable" | "disable" | "delete" | "showWindow" | "hideWindow";
export const MCP_CHANGE_ACTIONS: readonly McpChangeAction[] = ["enable", "disable", "delete", "showWindow", "hideWindow"];

/** Human settings are event-backed; active project snapshots never follow live edits. */
export class McpConnectionService {
  /** Inject event storage, identity/time sources, discovery and the release-owned bundled defaults. */
  constructor(
    private readonly deps: {
      events: EventStorePort;
      clock: ClockPort;
      ids: IdGeneratorPort;
      connections: McpConnectionPort;
      bundledServers?: McpConfiguration["bundledServers"];
    },
  ) {}

  /**
   * Read the latest registry event with the release's bundled servers in their order: each keeps its recorded switch, and
   * one the switches never recorded, such as a server a later release added (ADR-475), starts as the release ships it.
   * ADR-481: only a server the release ships with a window switch carries `showWindow`, hidden unless recorded otherwise.
   */
  async load(authority: McpAuthority): Promise<McpConfiguration> {
    const events = await this.deps.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "mcp_connection_registry",
      aggregateId: authority.subjectId,
      limit: 1,
    });
    const state = parseMcpConfiguration(
      events.at(-1)?.payload["configuration"] ?? { version: 0, connections: [] },
    );
    const release = this.deps.bundledServers;
    if (release === undefined) return state;
    return { ...state, bundledServers: release.map((server) => {
      const recorded = state.bundledServers?.find((entry) => entry.id === server.id);
      return { ...server, enabled: recorded?.enabled ?? server.enabled,
        ...(server.showWindow === undefined ? {} : { showWindow: recorded?.showWindow ?? server.showWindow }) };
    }) };
  }

  /** Discover the supplied endpoint before persisting it; preserve bundled switches and optimistic concurrency. */
  async save(
    command: McpCommand & { id?: string; url: string; enabled: boolean; credential?: McpCredentialReference; authentication?: McpOAuthAuthentication },
    authority: McpAuthority,
  ): Promise<McpConfiguration> {
    const recovered = await this.recover(command, authority);
    if (recovered) return recovered;
    const state = await this.load(authority);
    this.expected(state, command);
    const previous =
      command.id === undefined ? undefined : state.connections.find((entry) => entry.id === command.id);
    if (command.id !== undefined && !previous) throw mcpError("MCP_CONNECTION_NOT_FOUND", 404);
    if (!previous && state.connections.length >= 32) throw mcpError("MCP_CONNECTION_LIMIT", 400);
    const url = normalizeMcpUrl(command.url);
    if (state.connections.some((entry) => entry.id !== previous?.id && entry.url === url))
      throw mcpError("MCP_CONNECTION_EXISTS", 409);
    validateMcpCredential(command.credential);
    validateMcpAuthentication(command.authentication, command.credential);
    const id = previous?.id ?? this.deps.ids.nextId();
    const discovery = await this.deps.connections.discover(
      { id, url, ...(command.credential ? { credential: command.credential } : {}), ...(command.authentication ? { authentication: command.authentication } : {}) },
      { correlationId: authority.correlationId, configurationVersion: state.version + 1 },
    );
    const connection: McpConnection = {
      id,
      url,
      enabled: command.enabled,
      revision: (previous?.revision ?? 0) + 1,
      discovery,
      ...(command.credential ? { credential: command.credential } : {}),
      ...(command.authentication ? { authentication: command.authentication } : {}),
    };
    return this.append(command, authority, {
      ...state,
      version: state.version + 1,
      connections: previous
        ? state.connections.map((entry) => (entry.id === id ? connection : entry))
        : [...state.connections, connection],
    });
  }

  /**
   * Persist enable/disable/delete intent; bundled servers can be disabled but cannot be removed from the release catalog.
   * ADR-481: showWindow/hideWindow switch whether a bundled browser server's windows show; only such servers accept them.
   */
  async change(
    command: McpCommand & { id: string; action: McpChangeAction },
    authority: McpAuthority,
  ): Promise<McpConfiguration> {
    const recovered = await this.recover(command, authority);
    if (recovered) return recovered;
    const state = await this.load(authority);
    this.expected(state, command);
    const windowAction = command.action === "showWindow" || command.action === "hideWindow";
    const bundled = state.bundledServers?.find((entry) => entry.id === command.id);
    if (bundled && state.bundledServers) {
      if (command.action === "delete") throw mcpError("MCP_BUNDLED_DISABLE_REQUIRED", 400);
      if (windowAction && bundled.showWindow === undefined) throw mcpError("MCP_BUNDLED_WINDOW_UNSUPPORTED", 400);
      return this.append(command, authority, {
        ...state,
        version: state.version + 1,
        bundledServers: state.bundledServers.map((entry) =>
          entry.id !== command.id ? entry
            : windowAction ? { ...entry, showWindow: command.action === "showWindow" }
              : { ...entry, enabled: command.action === "enable" },
        ),
      });
    }
    if (!state.connections.some((entry) => entry.id === command.id))
      throw mcpError("MCP_CONNECTION_NOT_FOUND", 404);
    if (windowAction) throw mcpError("MCP_BUNDLED_WINDOW_UNSUPPORTED", 400);
    return this.append(command, authority, {
      ...state,
      version: state.version + 1,
      connections:
        command.action === "delete"
          ? state.connections.filter((entry) => entry.id !== command.id)
          : state.connections.map((entry) =>
              entry.id === command.id
                ? { ...entry, enabled: command.action === "enable", revision: entry.revision + 1 }
                : entry,
            ),
    });
  }

  /** Bind a component to one existing connection, or restore its default. This command never starts a server. */
  async setComponentProvider(
    command: McpCommand & { componentId: McpComponentId; connectionId: string | null },
    authority: McpAuthority,
  ): Promise<McpConfiguration> {
    const recovered = await this.recover(command, authority);
    if (recovered) return recovered;
    const state = await this.load(authority);
    this.expected(state, command);
    if (!MCP_COMPONENTS.some(component => component.id === command.componentId)) throw mcpError("MCP_COMPONENT_UNKNOWN", 400);
    const componentProviders = { ...state.componentProviders };
    if (command.connectionId === null) {
      delete componentProviders[command.componentId];
    } else {
      const connection = state.connections.find(entry => entry.id === command.connectionId);
      if (!isMcpComponentProvider(connection)) throw mcpError("MCP_COMPONENT_PROVIDER_UNAVAILABLE", 409);
      componentProviders[command.componentId] = command.connectionId;
    }
    return this.append(command, authority, { ...state, version: state.version + 1, componentProviders });
  }

  /** Probe a saved external endpoint without rewriting its discovery record or active project snapshots. */
  async test(id: string, authority: McpAuthority) {
    const state = await this.load(authority);
    const connection = state.connections.find((entry) => entry.id === id);
    if (!connection) throw mcpError("MCP_CONNECTION_NOT_FOUND", 404);
    return this.deps.connections.discover(connection, {
      correlationId: authority.correlationId,
      configurationVersion: state.version,
    });
  }

  /** Reject a stale Settings edit before discovery or any event append. */
  private expected(state: McpConfiguration, command: McpCommand) {
    if (state.version !== command.expectedVersion) throw mcpError("MCP_CONFIGURATION_CHANGED", 409);
  }
  /** Return current state for an exact command replay; reject reuse of a key for different intent. */
  private async recover(command: McpCommand, authority: McpAuthority) {
    const receipt = await this.deps.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: "mcp_connection_registry",
      aggregateId: authority.subjectId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt.status === "idempotencyConflict") throw mcpError("MCP_COMMAND_CONFLICT", 409);
    return receipt.status === "deduplicated" ? this.load(authority) : undefined;
  }
  /** Commit the human-authored configuration event through the aggregate version and idempotency fences. */
  private async append(command: McpCommand, authority: McpAuthority, configuration: McpConfiguration) {
    const result = await this.deps.events.append({
      ...command,
      event: {
        id: this.deps.ids.nextId(),
        schema: "orchestra.mcpConfiguration.event.v1",
        tenantId: authority.tenantId,
        aggregateType: "mcp_connection_registry",
        aggregateId: authority.subjectId,
        occurredAt: this.deps.clock.now(),
        actor: { kind: "human", id: authority.subjectId },
        correlationId: authority.correlationId,
        classification: ["internal"],
        payload: { configuration } as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated")
      throw mcpError("MCP_CONFIGURATION_CHANGED", 409);
    return this.load(authority);
  }
}
