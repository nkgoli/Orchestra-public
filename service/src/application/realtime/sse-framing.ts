/** Encodes committed events for the loopback SSE transport. */
import type { CommittedFeedFrame } from "./committed-feed.js";


/** Encodes one authoritative committed frame without embedding credentials. */
export function encodeCommittedFrame(frame: CommittedFeedFrame): Uint8Array {
  const wire = [
    "event: committed",
    `id: ${frame.id}`,
    `data: ${JSON.stringify(frame.data)}`,
    "",
    "",
  ].join("\n");
  return Buffer.from(wire, "utf8");
}
