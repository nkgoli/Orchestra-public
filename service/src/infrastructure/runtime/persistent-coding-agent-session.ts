/** Define the conversational execution seam, exact-attempt checkpoint reader and credential-free child environment. Keep developer debug payloads separate from operational failure metadata. */
import type {
  ProjectAgentBilling,
  ProjectAgentReasoningEffort,
  ProjectAgentSpeed,
  RemoteTaskExecutionPlacement,
  AgentPromptAttachment,
} from "../../domain/index.js";

import type { CodingAgentTurnCompletion, CodingAgentProfile } from "./coding-agent-profile.js";
import {
  ExecutionFailureError,
  executionFailureOf,
  type ExecutionFailure,
} from "../../ports/index.js";
import { backendExecutionFailure } from "./execution-failure.js";

const CHILD_ENVIRONMENT_NAMES = [
  "APPDATA",
  "COMSPEC",
  "HOME",
  "LOCALAPPDATA",
  "PATH",
  "PATHEXT",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "WINDIR",
] as const;

/** An authored input or explicit reconnection request, with bounded execution and presentation-only activity callbacks. */
export interface PersistentCodingAgentTurn {
  readonly onInputDelivered?: (sourceId: string, delivery: "prompt" | "steered",
    receipt?: { readonly causationId: string; readonly contextReceiptId: string }) => Promise<void>;
  /** Restore the runtime service's accepted turn instead of sending this prompt. */
  readonly reconnectExisting?: boolean;
  readonly onReconnected?: () => void;
  readonly prompt: string;
  /**
   * ADR-393: the full prompt for a turn whose `prompt` patches what this native conversation already received. The session
   * sends it instead when its backend reports that the runtime replaced the native conversation since the session's last turn.
   */
  readonly freshPrompt?: string;
  /** Verified workspace images delivered as ACP image content blocks. */
  readonly promptAttachments?: readonly AgentPromptAttachment[];
  /** ADR-394: the images that go with freshPrompt, when the patch's own leave out those the conversation already holds. */
  readonly freshPromptAttachments?: readonly AgentPromptAttachment[];
  /** Durable Orchestra identity for this input, not a provider-generated id. */
  readonly clientTurnId: string;
  readonly timeoutMs: number;
  readonly outputSchemaJson?: string;
  readonly contextReceiptId?: string;
  /** Fires once after the first observed model output or tool/approval activity. */
  readonly onFirstActivity?: () => void;
  /** First live, nonblank assistant text or public commentary for this input. Never sends content to the observer. */
  readonly onFirstVisibleOutput?: () => void;
  /** Bounded observation only; callback failures must not affect execution. */
  readonly onActivity?: () => void;
}

/** Admission data for one conversation: provider selection, workspace grants and execution authority remain explicit. */
export interface PersistentCodingAgentSessionConfig {
  /** Prompt-free roster check: use a disposable native session, never Task history. */
  readonly readinessProbe?: true;
  /** Service-selected history only. Current authority still owns every tool call. */
  readonly providerConversation?: {
    readonly attemptId: string;
    readonly workReceiptId: string;
    /** ADR-394: the native conversation an earlier attempt ran in; a turn whose patch it no longer holds sends its full prompt. */
    readonly conversationIdentity?: string;
  };
  readonly profile: CodingAgentProfile;
  /**
   * ADR-400: the standing instructions every full prompt of this session opens with. A runtime with a system channel holds
   * them there, and its turns leave the exact block out once the runtime confirms it holds them; other runtimes ignore it.
   */
  readonly systemInstructions?: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly role: "manager" | "consultant";
  /**
   * Defaults to true for consultant execution. Prompt-free roster preparation
   * explicitly disables it because that session cannot publish Task updates.
   */
  readonly includeAttemptBridgeAuthority?: boolean;
  /** Service-local link to the active Task for permission decisions only. Never forwarded to the provider. */
  readonly helperOwner?: import("./native-tool-permissions.js").HelperPermissionOwner;
  readonly sandbox: "read-only" | "workspace-write";
  readonly additionalWritableDirectories?: readonly string[];
  readonly additionalReadableDirectories?: readonly string[];
  /** ADR-346: the agent's own MCP servers the project blocks, read when the runtime starts. */
  readonly blockedMcpServers?: readonly string[];
  /** Real leased Task Git coordinates; branch is the allocation's initial name.
   * ADR-167 permits a local writable owner to choose a submitted branch; remote
   * and conversational sessions retain their prior branch policy. */
  readonly gitWorkspace?: {
    readonly repositoryId: string;
    readonly gitDirectory?: string;
    readonly gitCommonDirectory?: string;
    readonly branch: string;
    readonly baseCommit: string;
    readonly fence: number;
    readonly historyPolicy?: "preserve" | "rewrite";
  };
  /** Omitted by preserved Direct CLI project data and migrated to ACP on open. */
  readonly executionBackendId?: string;
  /** Exact human-selected opaque provider profile; never inferred by a backend. */
  readonly providerProfileId?: string;
  /** Exact durable Manager-authored remote placement for this Task turn. */
  readonly remoteExecution?: RemoteTaskExecutionPlacement;
  /** Provider-neutral preferences applied by managed execution backends. */
  readonly reasoningEffort?: ProjectAgentReasoningEffort;
  readonly speed?: ProjectAgentSpeed;
  readonly experimentalContextManagement?: boolean;
  /** ADR-496: how a Claude Code profile is billed; other runtimes ignore it. */
  readonly billing?: ProjectAgentBilling;
  /** Revalidated, content-free attempt-bridge head used only to confirm durability. */
  readonly workingSetCheckpointStatus?: () => Promise<{
    readonly checkpointId: string;
    readonly sequence: number;
  } | null>;
  readonly authority?: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly logicalAgentId?: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly workReceiptId: string;
    readonly correlationId: string;
  };
}

/** Build a bounded loopback reader for the current exact Task checkpoint head. */
export function attemptWorkingSetCheckpointStatusReader(input: {
  readonly base: string;
  readonly token: string;
  readonly taskId: string;
  readonly fetchImpl?: typeof fetch;
}): NonNullable<
  PersistentCodingAgentSessionConfig["workingSetCheckpointStatus"]
> {
  const base = new URL(input.base);
  const loopbackHostname = base.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (
    base.protocol !== "http:" ||
    !["127.0.0.1", "::1", "localhost"].includes(loopbackHostname) ||
    base.username.length > 0 ||
    base.password.length > 0 ||
    input.token.trim().length === 0 ||
    input.taskId.trim().length === 0
  ) {
    throw new Error("TASK_WORKING_SET_STATUS_READER_INVALID");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  return async () => {
    const response = await fetchImpl(
      new URL("/agent/v1/task/working-set", base),
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${input.token}`,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) throw new Error("TASK_WORKING_SET_STATUS_UNAVAILABLE");
    const body = await response.json();
    if (body?.taskId !== input.taskId) {
      throw new Error("TASK_WORKING_SET_STATUS_INVALID");
    }
    if (body.checkpoint === null) return null;
    if (
      typeof body.checkpoint !== "object" ||
      typeof body.checkpoint.checkpointId !== "string" ||
      body.checkpoint.checkpointId.length === 0 ||
      !Number.isSafeInteger(body.checkpoint.sequence) ||
      body.checkpoint.sequence < 1
    ) {
      throw new Error("TASK_WORKING_SET_STATUS_INVALID");
    }
    return {
      checkpointId: body.checkpoint.checkpointId,
      sequence: body.checkpoint.sequence,
    };
  };
}

/** ADR-260: a completed turn, marked when it ended at the model's output-token limit rather than by choice. */
export type PersistentTurnCompletion = CodingAgentTurnCompletion & {
  readonly outputLimited?: true;
};

/** A retained conversation with serialized turns, active steering and a separate continuity checkpoint operation. */
export interface PersistentCodingAgentSession {
  /** Inject into the captured active turn only; false means definite unsupported/idle, never uncertain delivery. */
  trySteer?(prompt: string, clientMessageId: string): Promise<boolean>;
  readonly runtimeKind: CodingAgentProfile["runtimeKind"];
  /** Provider identity is diagnostic/cache metadata only. */
  readonly sessionId: string | undefined;
  /** ADR-394: the digest naming the native conversation the last turn ran in, when the backend names it. */
  readonly conversationIdentity?: string | undefined;
  /** Starts and validates the ACP transport without sending a model prompt. */
  prepare?(): Promise<void>;
  runTurn(
    turn: PersistentCodingAgentTurn,
  ): Promise<PersistentTurnCompletion>;
  /** In-flight steering does not create Jira authority. */
  steer(prompt: string, clientMessageId: string): Promise<void>;
  /** Request one non-terminal continuity boundary without supplying semantics. */
  requestWorkingSetCheckpoint(
    reason:
      "providerSessionReplacement" | "projectLeadHandover" | "agentRequested",
  ): Promise<"requested" | "deferred" | "notNeeded" | "alreadyPending">;
  /** In-flight interruption leaves durable recovery to the Project Lead. */
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

/** Construct an adapter for the admitted runtime without choosing an alternate provider. */
export interface PersistentCodingAgentSessionFactory {
  open(
    config: PersistentCodingAgentSessionConfig,
  ): PersistentCodingAgentSession;
}

/** Content-free runtime coordinates and counters suitable for correlating a failure. */
export interface PersistentCodingAgentFailureDiagnostic {
  readonly runtimeSessionId?: string;
  readonly runtimeTurnId?: string;
  readonly statusCode?: number;
  readonly counters?: Readonly<Record<string, number>>;
}

/** Raw terminal evidence available only through the explicit developer-debug accessor. */
export interface PersistentCodingAgentDebugCapture {
  readonly terminalFailure: Buffer;
}

const persistentDebugCaptures = new WeakMap<
  PersistentCodingAgentSessionError,
  PersistentCodingAgentDebugCapture
>();

/** Preserve the typed execution cause and bounded diagnostics while keeping raw debug evidence off enumerable error fields. */
export class PersistentCodingAgentSessionError extends ExecutionFailureError {
  readonly reasonCode: string;
  readonly diagnostic: PersistentCodingAgentFailureDiagnostic | undefined;

  /** Prefer an existing typed failure and copy optional debug bytes into private weak storage. */
  constructor(
    reasonCode: string,
    cause?: unknown,
    diagnostic?: PersistentCodingAgentFailureDiagnostic,
    debugCapture?: PersistentCodingAgentDebugCapture,
    failure?: ExecutionFailure,
  ) {
    super(
      failure ??
        executionFailureOf(cause) ??
        backendExecutionFailure({
          cause: reasonCode,
          category: reasonCode.replace(/^PERSISTENT_BACKEND_/, ""),
          accepted: diagnostic?.runtimeSessionId !== undefined,
          identity:
            diagnostic?.runtimeSessionId === undefined
              ? {}
              : { sessionId: diagnostic.runtimeSessionId },
        }),
      cause,
    );
    this.name = "PersistentCodingAgentSessionError";
    this.reasonCode = this.failure.cause;
    this.diagnostic = diagnostic;
    if (debugCapture !== undefined) {
      persistentDebugCaptures.set(this, {
        terminalFailure: Buffer.from(debugCapture.terminalFailure),
      });
    }
  }
}

/** Expose bounded diagnostics only from this session error type, without inspecting arbitrary error payloads. */
export function persistentCodingAgentFailureDiagnostic(
  error: unknown,
): PersistentCodingAgentFailureDiagnostic | undefined {
  return error instanceof PersistentCodingAgentSessionError
    ? error.diagnostic
    : undefined;
}

/** Development-only raw terminal evidence, never part of operational diagnostics. */
export function persistentCodingAgentDebugCapture(
  error: unknown,
): PersistentCodingAgentDebugCapture | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const capture =
      current instanceof PersistentCodingAgentSessionError
        ? persistentDebugCaptures.get(current)
        : undefined;
    if (capture !== undefined)
      return { terminalFailure: Buffer.from(capture.terminalFailure) };
    current = current.cause;
  }
  return undefined;
}

/** Copy only credential-free variables into the admitted ACP child environment. */
export function persistentCodingAgentEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const byUpperName = new Map(
    Object.entries(parent).map(([name, value]) => [name.toUpperCase(), value]),
  );
  return Object.fromEntries(
    CHILD_ENVIRONMENT_NAMES.flatMap((name) => {
      const value = byUpperName.get(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}
