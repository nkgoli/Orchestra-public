/** Separates remote execution custody, current authority checks, authenticated transport and stored session records. A stored session alone does not authorize replay. */
import type {
  AgentCapability,
  AgentEvent,
  AgentInput,
  AgentSession,
  AgentTaskRequest,
  BackendHealth,
} from "../domain/index.js";

/** Binds an RPC route to the worker lease, context grant and runtime configuration admitted for the attempt. */
export interface RemoteAgentBackendRoute {
  readonly organizationId: string;
  readonly projectId: string;
  readonly workerNodeId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly contextGrantSha256: string;
  readonly capabilityId: string;
  readonly runtimeConfigurationSha256: string;
}

/** Authorizes each backend action against current Task binding and capability rather than trusting a stored route. */
export interface RemoteAgentBackendAuthorityPort {
  /** Resolves the currently authorized route for one action and optional existing session. */
  authorize(input: {
    readonly binding: AgentTaskRequest["binding"];
    readonly capabilityId: string;
    readonly action: "start" | "send" | "events" | "cancel" | "resume" | "close";
    readonly sessionId?: string;
  }): Promise<RemoteAgentBackendRoute>;
}

/** Carries provider-independent lifecycle commands across the worker control lane. */
export type RemoteAgentBackendCommand =
  | { readonly kind: "health" }
  | { readonly kind: "capabilities" }
  | { readonly kind: "start"; readonly request: AgentTaskRequest }
  | { readonly kind: "send"; readonly sessionId: string; readonly input: AgentInput }
  | { readonly kind: "cancel"; readonly sessionId: string }
  | { readonly kind: "resume"; readonly sessionId: string }
  | { readonly kind: "close"; readonly sessionId: string };

/** Returns lifecycle results or a correlated error whose retryability remains explicit. */
export type RemoteAgentBackendResponse =
  | { readonly kind: "health"; readonly health: BackendHealth }
  | { readonly kind: "capabilities"; readonly capabilities: readonly AgentCapability[] }
  | { readonly kind: "session"; readonly session: AgentSession }
  | { readonly kind: "accepted" }
  | {
    readonly kind: "error";
    readonly code: string;
    readonly retryable: boolean;
    readonly correlationId: string;
  };

/** Authenticated RPC carried by the P9-05 control lane. No provider type crosses this port. */
export interface RemoteAgentBackendTransportPort {
  /** Invokes one addressed command with stable command and idempotency identities. */
  invoke(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly commandId: string;
    readonly idempotencyKey: string;
    readonly command: RemoteAgentBackendCommand;
  }): Promise<RemoteAgentBackendResponse>;

  /** Resumes the session event stream after the caller's last committed sequence. */
  events(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly sessionId: string;
    readonly afterSequence: number;
  }): AsyncIterable<AgentEvent>;
}

/** Retains route and request custody alongside the last committed event sequence for reconnect. */
export interface RemoteAgentBackendSessionRecord {
  readonly session: AgentSession;
  readonly route: RemoteAgentBackendRoute;
  readonly requestId: string;
  readonly requestIdempotencyKey: string;
  readonly lastCommittedEventSequence: number;
  readonly version: number;
}

/** Stores remote session custody with request deduplication and version-checked updates. */
export interface RemoteAgentBackendSessionStorePort {
  /** Reads an existing session record by its stable session identity. */
  load(sessionId: string): Promise<RemoteAgentBackendSessionRecord | null>;
  /** Finds a prior start result by request and idempotency identity before creating another session. */
  loadByRequest(input: {
    readonly requestId: string;
    readonly idempotencyKey: string;
  }): Promise<RemoteAgentBackendSessionRecord | null>;
  /** Creates session custody or explicitly reports an identical replay or conflicting record. */
  create(record: RemoteAgentBackendSessionRecord): Promise<"saved" | "duplicate" | "conflict">;
  /** Advances session custody only from the expected stored version. */
  save(input: {
    readonly record: RemoteAgentBackendSessionRecord;
    readonly expectedVersion: number;
  }): Promise<"saved" | "versionConflict">;
}
