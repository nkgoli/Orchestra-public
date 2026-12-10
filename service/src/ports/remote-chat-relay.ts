/** ADR-345: injected security and time boundaries for the transient main-chat relay. */
import type {
  RemoteChatBrowserResult, RemoteChatConnection, RemoteChatDelivery,
  RemoteChatEnrollment, RemoteChatEnrollmentRequest, RemoteChatPairing,
  RemoteChatRequest, RemoteChatResult, RemoteChatSession,
} from "@orchestra/schemas/wire";

export type {
  RemoteChatBrowserResult, RemoteChatConnection, RemoteChatDelivery,
  RemoteChatEnrollment, RemoteChatEnrollmentRequest, RemoteChatPairing,
  RemoteChatRequest, RemoteChatResult, RemoteChatSession,
};

/** Scheduling is injected so expiry, dropped connections and deadlines need no real sleeps in checks. */
export interface RemoteChatClockPort {
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

/** Tokens have cryptographic entropy in composition; only their digests stay in the relay. */
export interface RemoteChatSecretsPort {
  token(): string;
  digest(token: string): string;
}

export interface RemoteChatRelayLimits {
  readonly pairingTtlMs: number;
  readonly sessionTtlMs: number;
  readonly requestTimeoutMs: number;
  readonly pollTimeoutMs: number;
  readonly presenceTtlMs: number;
  readonly maxComputers: number;
  readonly maxSessions: number;
  readonly maxPairings: number;
  readonly maxPendingRequests: number;
  readonly maxCommandsPerSession: number;
}

export interface RemoteChatRelayDependencies {
  readonly clock: RemoteChatClockPort;
  readonly ids: { nextId(): string };
  readonly secrets: RemoteChatSecretsPort;
  readonly limits?: Partial<RemoteChatRelayLimits>;
}
