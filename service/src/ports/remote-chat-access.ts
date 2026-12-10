/** ADR-368: the desktop's phone access — the gateway key held by the native vault, and the one bridge the service runs. */
import type { RemoteChatComputerSessions } from "@orchestra/schemas/wire";

/** The human's gateway key in the native vault, named by its exact reference and version. */
export interface RemoteChatKeyHandle {
  readonly credentialRef: string;
  readonly vaultVersion: number;
}

/** Reads the gateway key the human stored; the native broker returns it only for the exact reference and version. */
export interface RemoteChatKeyPort {
  read(handle: RemoteChatKeyHandle): Promise<string>;
}

/** A pairing invitation for the local UI. The link carries the one-use code in its fragment. */
export interface RemoteChatAccessPairing {
  readonly pairingUrl: string;
  /** Epoch milliseconds, by the gateway's clock. */
  readonly expiresAt: number;
}

/** A paired browser's session as the gateway lists it, without its credential. */
export type RemoteChatPairedSession = RemoteChatComputerSessions["sessions"][number];

/** One running bridge for one project. Composition supplies the local service's own port and session token. */
export interface RemoteChatAccessBridge {
  /** Enroll with the gateway and make the first pairing code. */
  start(): Promise<RemoteChatAccessPairing>;
  pair(): Promise<RemoteChatAccessPairing>;
  sessions(): Promise<readonly RemoteChatPairedSession[]>;
  revokeSession(sessionId: string): Promise<void>;
  /** Settles when the bridge stops: resolved after close, rejected when the gateway revoked the computer. */
  completed(): Promise<void>;
  close(): Promise<void>;
  /** Whether the last poll reached the gateway. */
  readonly connected: boolean;
}

export interface RemoteChatAccessBridgeConfiguration {
  readonly gatewayOrigin: string;
  readonly enrollmentToken: string;
  readonly installationId: string;
  readonly label: string;
  readonly projectId: string;
  readonly allowInsecureLoopback?: boolean;
}

export interface RemoteChatAccessBridgeFactoryPort {
  create(configuration: RemoteChatAccessBridgeConfiguration): RemoteChatAccessBridge;
}
