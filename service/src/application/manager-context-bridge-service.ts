/** Turn-fenced Manager capabilities for context reads and typed commands. Preparation-time MCP authentication remains separate from active-turn authority, and revocation is checked across asynchronous lookups. */
import type {
  AgentBridgeProvisionedSession,
  ManagerContextBridgeBinding,
  ManagerContextBridgePort,
  ManagerContextBridgeTurn,
  OperationalDiagnosticEvent,
} from "../ports/index.js";
import type { CollaborationAuthority } from "./collaboration-service.js";
import type { ProjectCorpusAuthority } from "./project-corpus-service.js";
import { agentSessionIdentity, type AgentTaskBinding, type AgentTerminalRequestReceipt, type JsonObject } from "../domain/index.js";
import { assertManagerSessionCommand, isManagerMcpRead, managerToolFailure, managerToolObject, managerToolText, type ManagerMcpCommand } from "./manager-mcp-commands.js";

/** Exact transport evidence; the bridge selects the runtime identity before a command is journaled. */
export type ManagerCommandRuntimeRequest = AgentTerminalRequestReceipt & { readonly kind: "managerCommand" };

/** Optional transport observation only; it supplies no command authority or cancellation signal. */
export interface ManagerCommandTrace {
  readonly now?: () => number;
  readonly record: (event: OperationalDiagnosticEvent) => void;
}

export interface ManagerContextBridgeAuthority {
  readonly sessionKind?: "human" | "project";
  readonly corpus: ProjectCorpusAuthority;
  readonly memory: CollaborationAuthority;
}

/** Current Manager identity and revalidation hook used by typed command handlers; the identity itself grants no Git or publication effect. */
export interface ManagerGitUpstreamAuthority {
  readonly sessionKind?: "human" | "project";
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly attemptId: string;
  readonly sourceMessageId: string;
  /** Unique to this activation, even when recovery retries the same message. */
  readonly turnId: string;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly validate: () => Promise<void>;
}

export interface ManagerCommandAuthority extends ManagerGitUpstreamAuthority {
  /** Recheck the project binding for a correction already accepted by the command journal. */
  readonly validateAcceptedCorrection?: () => Promise<void>;
}

interface Session {
  readonly binding: ManagerContextBridgeBinding;
  readonly tokenDigest: string;
  turn?: ManagerContextBridgeTurn;
  turnId?: string;
}

/** Ephemeral, turn-fenced access for the human-designated Lead; no synthetic Jira Task. */
export class ManagerContextBridgeService implements ManagerContextBridgePort {
  readonly #sessions = new Map<string, Session>();
  // One digest per inspected Task for this exact activation. Never cache a response or reuse a turn's authority.
  readonly #statusReads = new WeakMap<ManagerContextBridgeTurn, Map<string, string>>();
  /** Bind capability issuance, live configuration/turn checks and optional typed command dispatch. */
  constructor(private readonly options: {
    readonly onSessionRevoked?: (subjectId: string) => void;
    readonly tenantId: string;
    readonly nextId: () => string;
    readonly digest: (value: string) => string;
    readonly capabilities: {

      issue(): { readonly bearerToken: string; readonly tokenDigest: string };
      matches(candidate: string, expectedDigest: string): boolean;
    };
    readonly isCurrent: (binding: ManagerContextBridgeBinding) => Promise<boolean>;
    /** May admit an explicitly requested startup; never used for turn or tool authority. */
    readonly isConfigurationCurrent?: (binding: ManagerContextBridgeBinding) => Promise<boolean>;
    readonly command?: (authority: ManagerCommandAuthority, turn: ManagerContextBridgeTurn, command: ManagerMcpCommand, input: unknown,
      runtimeRequest?: ManagerCommandRuntimeRequest, trace?: ManagerCommandTrace) => Promise<JsonObject>;
  }) {}

  /** Advertise handler availability without granting a session permission to execute commands. */
  get supportsCommands(): boolean { return this.options.command !== undefined; }

  /** Resolve and revalidate the active turn identity before handing a typed command to its authority-enforcing handler. */
  async command(subjectId: string, command: ManagerMcpCommand, input: unknown,
    transport?: { readonly binding: AgentTaskBinding; readonly requestDigest: string }, trace?: ManagerCommandTrace): Promise<JsonObject> {
    const authority = await this.commandAuthority(subjectId);
    const session = this.#sessions.get(subjectId);
    const turn = session?.turn;
    if (authority === undefined || session === undefined || turn === undefined || this.options.command === undefined) throw managerToolFailure("MANAGER_TOOL_AUTHORITY_REQUIRED", 403);
    try {
      trace?.record({ severity: "info", code: "MANAGER_MCP_AUTHORITY_VALIDATED", subsystem: "toolGateway", stage: command,
        outcome: "succeeded", projectId: authority.projectId, attemptId: authority.attemptId, correlationId: authority.correlationId });
    } catch { /* Transport tracing cannot grant, refuse or delay command authority. */ }
    assertManagerSessionCommand(command, session.binding.sessionKind);
    await authority.validate();
    let runtimeRequest: ManagerCommandRuntimeRequest | undefined;
    if (transport !== undefined) {
      const sessionKind = session.binding.sessionKind;
      const expected: AgentTaskBinding = { tenantId: this.options.tenantId, projectId: session.binding.projectId,
        taskId: agentSessionIdentity(`manager:${session.binding.agentId}`, sessionKind),
        attemptId: agentSessionIdentity(`manager:${session.binding.projectRevision}:${session.binding.agentId}:mcp-v1`, sessionKind),
        workReceiptId: agentSessionIdentity(`manager-receipt:${session.binding.projectRevision}`, sessionKind) };
      if (isManagerMcpRead(command) || Object.keys(transport.binding).length !== 5 ||
          Object.entries(expected).some(([key, value]) => transport.binding[key as keyof AgentTaskBinding] !== value) ||
          !/^[a-f0-9]{64}$/u.test(transport.requestDigest)) throw managerToolFailure("MANAGER_TOOL_RUNTIME_BINDING_INVALID", 403);
      const requestId = managerToolObject(input).requestId;
      managerToolText(requestId, "request_id", 128);
      runtimeRequest = { kind: "managerCommand", binding: structuredClone(transport.binding), requestDigest: transport.requestDigest,
        requestIdentityHash: this.options.digest(JSON.stringify([transport.binding, "POST", `/agent/v1/manager/${command}`, requestId])) };
    }
    await authority.validate();
    const commandAuthority = command === "request_changes" ? {
      ...authority, validateAcceptedCorrection: async () => {
        if (!await this.options.isCurrent(session.binding)) throw managerToolFailure("MANAGER_CONTEXT_AUTHORITY_CHANGED", 409);
      },
    } : authority;
    if (!isManagerMcpRead(command)) this.#statusReads.delete(turn);
    const result = await this.options.command(commandAuthority, structuredClone(turn), command, input, runtimeRequest, trace);
    // Only the default get_work response contains a work head. Detail pages and checkout checks always pass through.
    const work = result.work;
    if (command !== "get_work" || !work || typeof work !== "object" || !("id" in work) || typeof work.id !== "string") return result;
    const reads = this.#statusReads.get(turn) ?? new Map<string, string>();
    const execution = result.execution;
    if (execution && typeof execution === "object" && "status" in execution && execution.status === "unavailable") {
      reads.delete(work.id);
      return result;
    }
    // Runtime or recovery can change even when the Task version does not. Compare the *fresh* full observation.
    const digest = this.options.digest(JSON.stringify(result));
    const unchanged = reads.get(work.id) === digest;
    reads.set(work.id, digest);
    this.#statusReads.set(turn, reads);
    if (!unchanged) return result;
    try {
      trace?.record({ severity: "info", code: "MANAGER_MCP_STATUS_UNCHANGED", subsystem: "toolGateway", stage: command,
        outcome: "succeeded", projectId: authority.projectId, attemptId: authority.attemptId, correlationId: authority.correlationId });
    } catch { /* Observability must not replace a fresh status result. */ }
    return { ...result, unchangedSincePreviousRead: true };
  }

  /** Issue an initially inactive capability and retain only its digest with a copied Manager binding. */
  provision(binding: ManagerContextBridgeBinding): AgentBridgeProvisionedSession {
    if (binding.sessionKind !== undefined && binding.sessionKind !== "human" && binding.sessionKind !== "project") {
      throw managerToolFailure("MANAGER_CONTEXT_SESSION_KIND_INVALID", 400);
    }
    const capability = this.options.capabilities.issue();
    const subjectId = `manager-context:${this.options.nextId()}`;
    this.#sessions.set(subjectId, { binding: structuredClone(binding), tokenDigest: capability.tokenDigest });
    return { subjectId, bearerToken: capability.bearerToken };
  }

  /** Authenticate ordinary bridge requests only while the issued session has an active turn. */
  authenticate(bearerToken: string): { readonly tenantId: string; readonly subjectId: string } | null {
    for (const [subjectId, session] of this.#sessions) {
      if (session.turn !== undefined && this.options.capabilities.matches(bearerToken, session.tokenDigest)) {
        return { tenantId: this.options.tenantId, subjectId };
      }
    }
    return null;
  }

  /** Bind an idle session to a current receipted turn, rechecking session identity after asynchronous authority validation. */
  async activate(subjectId: string, turn: ManagerContextBridgeTurn): Promise<void> {
    const session = this.#sessions.get(subjectId);
    if (session === undefined || session.turn !== undefined ||
        !turn.sourceMessageId || !turn.attemptId || !turn.contextReceiptId ||
        !/^(?:sha256:)?[a-f0-9]{64}$/u.test(turn.contextReceiptHash) ||
        !await this.options.isCurrent(session.binding)) throw new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED");
    // A revocation while checking current authority must not resurrect a capability.
    if (this.#sessions.get(subjectId) !== session || session.turn !== undefined) throw new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED");
    session.turn = structuredClone(turn);
    session.turnId = this.options.nextId();
  }

  /** Remove active-turn access only for the matching attempt, leaving the reusable session capability provisioned. */
  deactivate(subjectId: string, attemptId: string): void {
    const session = this.#sessions.get(subjectId);
    if (session?.turn?.attemptId === attemptId) {
      delete session.turn;
      delete session.turnId;
    }
  }

  /** Delete the session and notify revocation only when the capability existed. */
  revoke(subjectId: string): void {
    if (this.#sessions.delete(subjectId)) this.options.onSessionRevoked?.(subjectId);
  }

  /** Connection discovery during runtime preparation grants no tool execution. */
  async configurationProject(subjectId: string): Promise<string | undefined> {
    const session = this.#sessions.get(subjectId);
    const isCurrent = this.options.isConfigurationCurrent ?? this.options.isCurrent;
    if (!session || !await isCurrent(session.binding) || this.#sessions.get(subjectId) !== session) return undefined;
    return session.binding.projectId;
  }

  /** Only the MCP transport routes may use this preparation-time identity. */
  authenticateMcp(bearerToken: string): { tenantId: string; subjectId: string } | null {
    for (const [subjectId, session] of this.#sessions) {
      if (this.options.capabilities.matches(bearerToken, session.tokenDigest)) return { tenantId: this.options.tenantId, subjectId };
    }
    return null;
  }

  /** Project-only effect authority; a human conversation cannot refresh Git or acquire desktop control. */
  async gitUpstreamAuthority(subjectId: string): Promise<ManagerGitUpstreamAuthority | undefined> {
    const authority = await this.commandAuthority(subjectId);
    return authority?.sessionKind === "human" ? undefined : authority;
  }

  /** Capture the active session identity; command dispatch separately restricts the human session to reads and forwarding. */
  async commandAuthority(subjectId: string): Promise<ManagerGitUpstreamAuthority | undefined> {
    if (!subjectId.startsWith("manager-context:")) return undefined;
    const session = this.#sessions.get(subjectId);
    const turn = session?.turn;

    const changed = () => Object.assign(new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED"), {
      statusCode: 409, orchestraReasonCode: "MANAGER_CONTEXT_AUTHORITY_CHANGED",
    });
    if (session === undefined || turn === undefined) throw changed();

    // Check both before and after the awaited binding lookup so deactivation or replacement cannot reuse stale authority.
    const validate = async () => {
      if (this.#sessions.get(subjectId) !== session || session.turn !== turn ||
        !await this.options.isCurrent(session.binding) ||
        this.#sessions.get(subjectId) !== session || session.turn !== turn) throw changed();
    };
    await validate();
    return { tenantId: this.options.tenantId, subjectId, projectId: session.binding.projectId,
      ...(session.binding.sessionKind === undefined ? {} : { sessionKind: session.binding.sessionKind }),
      actorId: session.binding.agentId, attemptId: turn.attemptId, sourceMessageId: turn.sourceMessageId,
      turnId: session.turnId!,
      correlationId: `manager-context:${turn.attemptId}`, classification: ["internal"], validate };
  }

  /** Derive corpus and memory scope from the still-current active turn, preserving its receipt and input-attachment references. */
  async authority(subjectId: string): Promise<ManagerContextBridgeAuthority | undefined> {
    if (!subjectId.startsWith("manager-context:")) return undefined;
    const session = this.#sessions.get(subjectId);
    const turn = session?.turn;
    if (session === undefined || turn === undefined || !await this.options.isCurrent(session.binding) ||
        this.#sessions.get(subjectId) !== session || session.turn !== turn) {
      throw Object.assign(new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED"), {
        statusCode: 409, orchestraReasonCode: "MANAGER_CONTEXT_AUTHORITY_CHANGED",
      });
    }
    const binding = session.binding;
    const common = { tenantId: this.options.tenantId, projectId: binding.projectId,
      correlationId: `manager-context:${turn.attemptId}` };
    return {
      ...(binding.sessionKind === undefined ? {} : { sessionKind: binding.sessionKind }),
      corpus: {
        ...common, workItemId: turn.sourceMessageId, logicalAgentId: binding.agentId,
        attemptId: turn.attemptId, classifications: ["internal"], repositoryScope: "project",
        inputAttachments: turn.inputAttachments, rootContextReceiptId: turn.contextReceiptId,
        rootContextReceiptHash: turn.contextReceiptHash,
        destination: `runtime:${binding.runtimeKind ?? "opaque"}:model:${this.options.digest(binding.configuredModel ?? "opaque").slice(0, 32)}`,
        actor: { id: binding.agentId, agentAttemptId: turn.attemptId, executorId: "executor:manager-turn" },
      },
      memory: {
        ...common, actorId: binding.agentId, actorKind: "agent", classification: ["internal"],
        ...(binding.runtimeKind === undefined || !binding.configuredModel ? {} : {
          agentAttribution: { runtimeKind: binding.runtimeKind, configuredModel: binding.configuredModel },
        }),
      },
    };
  }
}
