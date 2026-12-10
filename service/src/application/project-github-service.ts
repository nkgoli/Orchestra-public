/** FR-GIT-006 / NFR-SEC-001: explicit connection and fenced, journaled GitHub effects. */
import {
  GITHUB_OPERATIONS, GITHUB_TOOL_NAMES, PROJECT_GITHUB_CONNECTION_SCHEMA, PROJECT_GITHUB_INVOCATION_SCHEMA,
  ProjectGitHubError, canonicalize, gitHubObject, isGitHubReadTool, parseGitHubConnection,
  parseGitHubCredential, parseGitHubCliAccount, parseGitHubRepository, validateGitHubToolCall,
  githubToolWriteOperation, type GitHubWriteOperation,
  type CanonicalValue, type GitHubConnection, type GitHubOperation, type GitHubRepository,
  type GitHubCredential, type GitHubCliAccount, type GitHubToolDefinition, type JsonObject, type CommittedDomainEvent,
} from "../domain/index.js";
import type { AppendDomainEventRequest, ClockPort, EventStorePort, IdGeneratorPort, ProjectGitHubGatewayPort } from "../ports/index.js";

export interface ProjectGitHubProjection {
  readonly projectId: string;
  readonly version: number;
  readonly status: "disconnected" | "connected" | "credentialUnavailable" | "unavailable";
  readonly repository?: GitHubRepository;
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly authentication?: "githubCli";
  readonly accountId?: string;
  readonly accountLogin?: string;
  readonly operations: readonly GitHubOperation[];
  readonly notice?: string;
}
export interface ProjectGitHubAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly correlationId: string;
}
export interface ProjectGitHubAgentAuthority extends ProjectGitHubAuthority {
  readonly workItemId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly readOnly: boolean;
  readonly githubOperations: readonly GitHubWriteOperation[];
  /** Reload the exact Task/turn authority before dispatch and before projection. */
  readonly validate: () => Promise<void>;
}
export interface ProjectGitHubCommand {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}

/** Manage repository connections and journal agent GitHub calls so uncertain remote effects are never blindly replayed. */
export class ProjectGitHubService {
  /** Inject connection/event persistence and the optional native GitHub gateway; absence remains an explicit capability state. */
  constructor(private readonly dependencies: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly digest: (value: string) => string;
    readonly gateway?: ProjectGitHubGatewayPort;
  }) {}

  /** Read the latest project connection and verify snapshot/version agreement; an absent aggregate is disconnected at version zero. */
  async load(authority: Pick<ProjectGitHubAuthority, "tenantId" | "projectId">): Promise<GitHubConnection> {
    const events = await this.dependencies.events.loadAggregate({
      tenantId: authority.tenantId, aggregateType: "project_github_connection", aggregateId: authority.projectId, limit: 1,
    });
    const event = events[0];
    if (event === undefined) return { projectId: authority.projectId, version: 0, status: "disconnected" };
    const state = parseGitHubConnection(event.payload["connection"]);
    if (event.schema !== PROJECT_GITHUB_CONNECTION_SCHEMA || state.projectId !== authority.projectId ||
        state.version !== event.aggregate.sequence) throw new ProjectGitHubError("GITHUB_CONNECTION_STATE_INVALID");
    return state;
  }

  /** Combine durable connection metadata with current credential availability to expose usable operations and a user-facing status. */
  async projection(authority: ProjectGitHubAuthority): Promise<ProjectGitHubProjection> {
    const state = await this.load(authority);
    if (state.status === "disconnected") return {
      projectId: state.projectId, version: state.version,
      status: this.dependencies.gateway === undefined ? "unavailable" : "disconnected", operations: [],
      ...(this.dependencies.gateway === undefined ? { notice: "The installed native GitHub capability is unavailable." } : {}),
    };
    const available = await this.dependencies.gateway?.metadata(parseGitHubCredential(state)) ?? "unavailable";
    return {
      projectId: state.projectId, version: state.version, repository: state.repository!,
      ...parseGitHubCredential(state),
      status: available === "available" ? "connected" : available,
      operations: available === "available" ? [...GITHUB_OPERATIONS] : [],
      notice: available === "available"
        ? state.authentication === "githubCli"
          ? "Using the existing GitHub CLI login. Repository access and the selected account are checked for operations; no separate token or GitHub MCP server is required."
          : "Repository access was verified at connection. GitHub checks token permissions on every operation."
        : available === "credentialUnavailable"
        ? state.authentication === "githubCli"
          ? "The GitHub CLI login is missing or the active account has changed. Check gh auth status and reconnect this repository."
          : "The saved native credential is missing or has changed. Reconnect this repository."
        : "The installed native GitHub capability is unavailable.",
    };
  }

  /** Read the native gateway’s current CLI account metadata, reporting unavailability when no gateway is installed. */
  async cliAccount(): Promise<GitHubCliAccount> {
    return this.dependencies.gateway === undefined ? { status: "unavailable" }
      : parseGitHubCliAccount(await this.dependencies.gateway.cliAccount());
  }

  /** Verify the chosen repository and credentials before recording a versioned connection; matching retries reuse the committed connection. */
  async connect(command: ProjectGitHubCommand & { readonly repository: GitHubRepository } & GitHubCredential,
    authority: ProjectGitHubAuthority): Promise<ProjectGitHubProjection> {
    if (await this.replay(command, authority)) return this.projection(authority);
    const state = await this.load(authority);
    this.expectedVersion(state, command);
    const repository = parseGitHubRepository(command.repository);
    const credential = parseGitHubCredential(command);
    const verified = await this.gateway().verify({ repository, ...credential });
    await this.appendConnection(command, authority, parseGitHubConnection({
      projectId: authority.projectId, version: command.expectedVersion + 1, status: "connected",
      repository, ...credential, defaultBranch: verified.defaultBranch,
    }));
    return this.projection(authority);
  }

  /** Revoke this project’s connection with an optimistic version while retaining shared credentials in the native vault. */
  async disconnect(command: ProjectGitHubCommand, authority: ProjectGitHubAuthority): Promise<ProjectGitHubProjection> {
    if (await this.replay(command, authority)) return this.projection(authority);
    this.expectedVersion(await this.load(authority), command);
    // Disconnect revokes this project's use. Vault deletion remains an explicit human
    // operation; another connection may refer to the same protected credential.
    await this.appendConnection(command, authority, {
      projectId: authority.projectId, version: command.expectedVersion + 1, status: "disconnected",
    });
    return this.projection(authority);
  }

  /** ADR-353: the repository a connection names, for an import preview; undefined when the project is not connected. */
  static connectedRepository(latest: CommittedDomainEvent | undefined): GitHubRepository | undefined {
    if (latest === undefined) return undefined;
    const state = parseGitHubConnection(latest.payload["connection"]);
    return state.status === "disconnected" ? undefined : state.repository;
  }

  /** ADR-353: a GitHub connection arrives disconnected, recorded as the importing human; nothing when it is not connected. */
  arrivalAppend(projectId: string, latest: CommittedDomainEvent | undefined,
    command: { readonly actorId: string; readonly correlationId: string; readonly idempotencyKey: string }): AppendDomainEventRequest | undefined {
    if (ProjectGitHubService.connectedRepository(latest) === undefined) return undefined;
    const connection = { projectId, version: latest!.aggregate.sequence + 1, status: "disconnected" as const };
    return {
      expectedVersion: latest!.aggregate.sequence, idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: this.dependencies.digest(canonicalize(connection as unknown as CanonicalValue)),
      event: {
        id: this.dependencies.ids.nextId(), schema: PROJECT_GITHUB_CONNECTION_SCHEMA, tenantId: latest!.tenantId, projectId,
        aggregateType: "project_github_connection", aggregateId: projectId, occurredAt: this.dependencies.clock.now(),
        actor: { kind: "human", id: command.actorId }, correlationId: command.correlationId, classification: ["internal"],
        payload: { connection: connection as unknown as JsonObject },
      },
    };
  }

  /** Validate current Task authority and credentials, then bound the catalog and expose only known tools allowed by the read/write grant. */
  async tools(authority: ProjectGitHubAgentAuthority): Promise<readonly GitHubToolDefinition[]> {
    await authority.validate();
    const state = await this.load(authority);
    if (state.status !== "connected" || this.dependencies.gateway === undefined) return [];
    await this.requireCredential(state);
    const tools = await this.gateway().listTools({
      ...parseGitHubCredential(state), repository: state.repository!, readOnly: authority.readOnly,
      mcpContext: { projectId: authority.projectId, correlationId: authority.correlationId, workItemId: authority.workItemId, attemptId: authority.attemptId, configurationVersion: state.version },
    });
    await this.revalidate(state, authority);
    if (tools.length > GITHUB_TOOL_NAMES.length || JSON.stringify(tools).length > 256 * 1024) {
      throw new ProjectGitHubError("GITHUB_TOOL_CATALOG_INVALID", 503);
    }
    const names = new Set<string>();
    return tools.filter((tool) => {
      const operation = githubToolWriteOperation(tool.name);
      return operation === undefined || authority.githubOperations.includes(operation);
    }).map((tool) => {
      if (!GITHUB_TOOL_NAMES.includes(tool.name) || names.has(tool.name) ||
          (authority.readOnly && !isGitHubReadTool(tool.name)) || typeof tool.description !== "string" ||
          tool.description.length > 16_384 || !safeSchema(tool.inputSchema, 0)) {
        throw new ProjectGitHubError("GITHUB_TOOL_CATALOG_INVALID", 503);
      }
      names.add(tool.name);
      return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: isGitHubReadTool(tool.name), destructiveHint: false, openWorldHint: true } };
    });
  }

  /** Journal invocation before gateway dispatch, revalidate authority around the effect, and return only committed completed results on replay. */
  async call(command: { readonly name: string; readonly arguments: unknown; readonly idempotencyKey: string },
    authority: ProjectGitHubAgentAuthority): Promise<JsonObject> {
    await authority.validate();
    const connection = await this.load(authority);
    if (connection.status !== "connected") throw new ProjectGitHubError("GITHUB_NOT_CONNECTED", 409);
    const writeOperation = githubToolWriteOperation(command.name);
    if (writeOperation !== undefined && !authority.githubOperations.includes(writeOperation)) {
      throw new ProjectGitHubError("GITHUB_OPERATION_FORBIDDEN", 403);
    }
    const args = validateGitHubToolCall({ ...command, repository: connection.repository!,
      readOnly: authority.readOnly, defaultBranch: connection.defaultBranch! });
    const fingerprint = this.dependencies.digest(canonicalize({
      tool: command.name, arguments: args, projectId: authority.projectId, workItemId: authority.workItemId,
      attemptId: authority.attemptId, fence: authority.fence, connectionVersion: connection.version,
    } as CanonicalValue));
    const aggregateId = `github-call:${this.dependencies.digest(JSON.stringify([authority.projectId, authority.attemptId, command.idempotencyKey]))}`;
    const prior = await this.dependencies.events.loadAggregate({
      tenantId: authority.tenantId, aggregateType: "project_github_invocation", aggregateId,
    });
    // A started or quarantined invocation may already have affected GitHub; only a completed receipt permits result replay.
    if (prior.length > 0) {
      if (prior[0]!.payload["fingerprint"] !== fingerprint) throw new ProjectGitHubError("GITHUB_IDEMPOTENCY_CONFLICT");
      const last = prior.at(-1)!.payload;
      if (last["phase"] === "completed") {
        await this.revalidate(connection, authority);
        return gitHubObject(last["result"]) as JsonObject;
      }
      throw new ProjectGitHubError(last["phase"] === "failed" && typeof last["code"] === "string"
        ? last["code"] : "GITHUB_OPERATION_OUTCOME_UNKNOWN");
    }
    await this.requireCredential(connection);
    await this.revalidate(connection, authority);
    await this.appendInvocation(aggregateId, 0, {
      phase: "started", fingerprint, tool: command.name, connectionVersion: connection.version,
      workItemId: authority.workItemId, attemptId: authority.attemptId, fence: authority.fence,
    }, authority);
    let result: JsonObject;
    try {
      await this.revalidate(connection, authority);
      result = await this.gateway().call({ ...parseGitHubCredential(connection), repository: connection.repository!,
        readOnly: authority.readOnly, defaultBranch: connection.defaultBranch!, name: command.name, arguments: args,
        mcpContext: { projectId: authority.projectId, correlationId: authority.correlationId, workItemId: authority.workItemId, attemptId: authority.attemptId, configurationVersion: connection.version } });
    } catch (error) {
      const code = error instanceof ProjectGitHubError ? error.code : "GITHUB_OPERATION_OUTCOME_UNKNOWN";
      await this.appendInvocation(aggregateId, 1, { phase: code.endsWith("OUTCOME_UNKNOWN") ? "outcomeUnknown" : "failed", fingerprint, code }, authority);
      throw new ProjectGitHubError(code, 409);
    }
    if (JSON.stringify(result).length > 512 * 1024) {
      await this.appendInvocation(aggregateId, 1, { phase: "outcomeUnknown", fingerprint, code: "GITHUB_RESULT_LIMIT" }, authority);
      throw new ProjectGitHubError("GITHUB_OPERATION_OUTCOME_UNKNOWN");
    }
    // The remote effect has occurred. If authority moved meanwhile, quarantine the result instead of exposing it under the stale grant.
    try { await this.revalidate(connection, authority); }
    catch {
      await this.appendInvocation(aggregateId, 1, { phase: "quarantined", fingerprint, code: "GITHUB_AUTHORITY_CHANGED" }, authority);
      throw new ProjectGitHubError("GITHUB_OPERATION_OUTCOME_UNKNOWN");
    }
    await this.appendInvocation(aggregateId, 1, { phase: "completed", fingerprint, result }, authority);
    return result;
  }

  /** Require the saved credential/account binding to remain available through the native gateway. */
  private async requireCredential(connection: GitHubConnection): Promise<void> {
    const availability = await this.gateway().metadata(parseGitHubCredential(connection));
    if (availability !== "available") throw new ProjectGitHubError(
      availability === "credentialUnavailable" ? "GITHUB_CREDENTIAL_UNAVAILABLE" : "GITHUB_CAPABILITY_UNAVAILABLE", 503);
  }

  /** Resolve the installed native gateway or fail with a distinct capability-unavailable error. */
  private gateway(): ProjectGitHubGatewayPort {
    if (this.dependencies.gateway === undefined) throw new ProjectGitHubError("GITHUB_CAPABILITY_UNAVAILABLE", 503);
    return this.dependencies.gateway;
  }
  /** Reload Task authority and project connection version, then recheck credentials before dispatch or result projection. */
  private async revalidate(connection: GitHubConnection, authority: ProjectGitHubAgentAuthority): Promise<void> {
    await authority.validate();
    const current = await this.load(authority);
    if (current.status !== "connected" || current.version !== connection.version) throw new ProjectGitHubError("GITHUB_AUTHORITY_CHANGED");
    await this.requireCredential(current);
  }

  /** Reject a connection command authored against an older project connection snapshot. */
  private expectedVersion(state: GitHubConnection, command: ProjectGitHubCommand): void {
    if (state.version !== command.expectedVersion) throw new ProjectGitHubError("GITHUB_VERSION_CONFLICT");
  }
  /** Recognize an exact committed connection command and reject key reuse with different input. */
  private async replay(command: ProjectGitHubCommand, authority: ProjectGitHubAuthority): Promise<boolean> {
    const receipt = await this.dependencies.events.readIdempotencyReceipt({
      tenantId: authority.tenantId, aggregateType: "project_github_connection", aggregateId: authority.projectId,
      idempotencyKey: command.idempotencyKey, idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt.status === "idempotencyConflict") throw new ProjectGitHubError("GITHUB_IDEMPOTENCY_CONFLICT");
    return receipt.status === "deduplicated";
  }
  /** Persist the human-authored connection snapshot with its expected version and replay fingerprint. */
  private async appendConnection(command: ProjectGitHubCommand, authority: ProjectGitHubAuthority, connection: GitHubConnection): Promise<void> {
    const result = await this.dependencies.events.append({
      expectedVersion: command.expectedVersion, idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      event: {
        id: this.dependencies.ids.nextId(), schema: PROJECT_GITHUB_CONNECTION_SCHEMA,
        tenantId: authority.tenantId, projectId: authority.projectId, aggregateType: "project_github_connection", aggregateId: authority.projectId,
        occurredAt: this.dependencies.clock.now(), actor: { kind: "human", id: authority.actorId },
        correlationId: authority.correlationId, classification: ["internal"],
        payload: { connection: connection as unknown as JsonObject },
      },
    });
    if (result.status === "idempotencyConflict") throw new ProjectGitHubError("GITHUB_IDEMPOTENCY_CONFLICT");
    if (result.status === "versionConflict") throw new ProjectGitHubError("GITHUB_VERSION_CONFLICT");
  }
  /** Require a fresh durable journal append at each effect boundary; persistence uncertainty becomes an unknown operation outcome. */
  private async appendInvocation(aggregateId: string, version: number, payload: JsonObject, authority: ProjectGitHubAgentAuthority): Promise<void> {
    const result = await this.dependencies.events.append({
      expectedVersion: version, idempotencyKey: `${aggregateId}:${version}`,
      idempotencyFingerprint: this.dependencies.digest(canonicalize(payload as CanonicalValue)),
      event: {
        id: this.dependencies.ids.nextId(), schema: PROJECT_GITHUB_INVOCATION_SCHEMA,
        tenantId: authority.tenantId, projectId: authority.projectId, aggregateType: "project_github_invocation", aggregateId,
        occurredAt: this.dependencies.clock.now(), actor: { kind: "agent", id: authority.actorId, agentAttemptId: authority.attemptId },
        correlationId: authority.correlationId, classification: ["internal"], payload,
      },
    }).catch(() => { throw new ProjectGitHubError("GITHUB_OPERATION_OUTCOME_UNKNOWN"); });
    if (result.status !== "appended") throw new ProjectGitHubError("GITHUB_OPERATION_OUTCOME_UNKNOWN");
  }
}

/** Bound schema depth, collection size and string length while rejecting reference indirection in the native tool catalog. */
function safeSchema(value: unknown, depth: number): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === "number" || typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 16_384;
  if (Array.isArray(value)) return value.length <= 128 && value.every((item) => safeSchema(item, depth + 1));
  if (typeof value !== "object" || Object.keys(value).length > 128) return false;
  return Object.entries(value).every(([key, entry]) => key !== "$ref" && key !== "$dynamicRef" && safeSchema(entry, depth + 1));
}
