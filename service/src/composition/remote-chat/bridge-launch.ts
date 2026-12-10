/** Source/sidecar launch seam for ADR-345; the private stdin packet is consumed in memory before credentials can reach child-process environments. */
import type { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RemoteChatDesktopBridge, remoteKeys, remoteObject, type RemoteChatBridgeConfiguration } from "../../infrastructure/index.js";
import type { RemoteChatPairing } from "@orchestra/schemas/wire/remote-chat";
import type { RemoteChatAccessBridge } from "../../ports/index.js";

/** Read one private bounded launch packet; no config file, argument, environment secret or logger receives its bytes. */
export async function readRemoteChatLaunchPacket(stream: Readable, local?: { port: number; sessionToken: string }): Promise<RemoteChatBridgeConfiguration> {
  let text = "";
  for await (const chunk of stream) {
    text += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (Buffer.byteLength(text, "utf8") > 16 * 1024) throw new Error("REMOTE_CHAT_LAUNCH_PACKET_INVALID");
    if (text.includes("\n")) break;
  }
  const input = remoteObject(JSON.parse(text.trim()) as unknown);
  remoteKeys(input, ["gatewayOrigin", "enrollmentToken", "installationId", "label", "projectId", "localPort", "localSessionToken", "allowInsecureLoopback"],
    ["gatewayOrigin", "enrollmentToken", "installationId", "label", "projectId", ...(local === undefined ? ["localPort", "localSessionToken"] : [])]);
  for (const key of ["gatewayOrigin", "enrollmentToken", "installationId", "label", "projectId"]) {
    if (typeof input[key] !== "string") throw new Error("REMOTE_CHAT_LAUNCH_PACKET_INVALID");
  }
  if (input["allowInsecureLoopback"] !== undefined && typeof input["allowInsecureLoopback"] !== "boolean") throw new Error("REMOTE_CHAT_LAUNCH_PACKET_INVALID");
  if (local !== undefined && (input["localPort"] !== undefined || input["localSessionToken"] !== undefined)) throw new Error("REMOTE_CHAT_LAUNCH_PACKET_INVALID");
  if (local === undefined && (typeof input["localPort"] !== "number" || typeof input["localSessionToken"] !== "string")) throw new Error("REMOTE_CHAT_LAUNCH_PACKET_INVALID");
  return {
    gatewayOrigin: input["gatewayOrigin"] as string, enrollmentToken: input["enrollmentToken"] as string,
    installationId: input["installationId"] as string, label: input["label"] as string, projectId: input["projectId"] as string,
    localPort: local?.port ?? input["localPort"] as number, localSessionToken: local?.sessionToken ?? input["localSessionToken"] as string,
    ...(input["allowInsecureLoopback"] === undefined ? {} : { allowInsecureLoopback: input["allowInsecureLoopback"] as boolean }),
  };
}

/** Native/source composition supplies real clock, IDs, bounded HTTP and abortable reconnect waits. */
export function createRemoteChatBridge(configuration: RemoteChatBridgeConfiguration): RemoteChatDesktopBridge {
  return new RemoteChatDesktopBridge(configuration, {
    now: Date.now, nextId: randomUUID,
    fetch: (url, init) => fetch(url, { ...init,
      signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(init.signal === undefined || init.signal === null ? [] : [init.signal])]),
    }),
    wait: signal => delay(1_000, undefined, { signal }),
  });
}

/** The only credential deliberately returned to the local UI is the short-lived, single-use pairing invitation. */
export function remoteChatPairingForUi(configuration: RemoteChatBridgeConfiguration, pairing: RemoteChatPairing) {
  const url = new URL("/chat.html", configuration.gatewayOrigin);
  url.hash = `pairingToken=${encodeURIComponent(pairing.pairingToken)}`;
  return { type: "remoteChatPairing" as const, pairingUrl: url.href, expiresAt: pairing.expiresAt };
}

/** ADR-368: the bridge the service runs for phone access; the desktop receives pairing links, never the code's raw form or a credential. */
export function createRemoteChatAccessBridge(configuration: RemoteChatBridgeConfiguration,
  bridge: RemoteChatDesktopBridge = createRemoteChatBridge(configuration)): RemoteChatAccessBridge {
  const invitation = (pairing: RemoteChatPairing) => {
    const { pairingUrl, expiresAt } = remoteChatPairingForUi(configuration, pairing);
    return { pairingUrl, expiresAt };
  };
  return {
    start: async () => invitation(await bridge.start()),
    pair: async () => invitation(await bridge.pair()),
    sessions: () => bridge.sessions(),
    revokeSession: (sessionId) => bridge.revokeSession(sessionId),
    completed: () => bridge.completed(),
    close: () => bridge.close(),
    get connected() { return bridge.connected; },
  };
}
