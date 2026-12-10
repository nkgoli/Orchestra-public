/** ADR-368: phone access, as the local service reports and changes it. Every answer is the service's whole view. */
import type { RemoteChatAccessView, RemoteChatKeyReference } from "@orchestra/schemas/wire/remote-chat-access";

export interface RemoteChatAccessClientPort {
  /** Read phone access now: the gateway address, the key reference, and whether it is on. */
  load(signal?: AbortSignal): Promise<RemoteChatAccessView>;
  /** Replace the gateway address and key reference under the record version; null clears either. */
  saveSettings(expectedVersion: number, gatewayOrigin: string | null, key: RemoteChatKeyReference | null): Promise<RemoteChatAccessView>;
  /** Turn phone access on for one registered project, replacing access for any other. */
  turnOn(projectId: string): Promise<RemoteChatAccessView>;
  /** Make another pairing code. */
  newCode(): Promise<RemoteChatAccessView>;
  /** End one paired phone's session. */
  disconnect(sessionId: string): Promise<RemoteChatAccessView>;
  /** Turn phone access off. */
  turnOff(): Promise<RemoteChatAccessView>;
}
