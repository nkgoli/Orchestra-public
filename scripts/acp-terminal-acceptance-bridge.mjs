/** Provide a synthetic loopback bridge for installed ACP terminal-report acceptance checks. */

import { createServer } from "node:http";

// Synthetic, loopback-only bridge for the installed-runtime acceptance harness.
// Mirror a Task without a peer grant: completion makes no inbox checkpoint (ADR-207),
// and an explicit collaboration_inbox read gets the service's no-grant reply.
export function createTerminalBridgeFixture() {
  const token = "phase8-acp-terminal-acceptance-token";
  let accepted;
  let checkpointCount = 0;

  /** Authenticate fixture POSTs, count inbox requests and retain the last JSON update; this is not production schema validation. */
  const handleRequest = (request, response) => {
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${token}`) {
      request.resume();
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/agent/v1/technical-collaboration/inbox") {
      checkpointCount += 1;
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        items: [],
        pendingCount: 0,
        guidance: "No technical collaboration grant on this Task.",
      }));
      return;
    }
    if (request.url !== "/agent/v1/updates") {
      request.resume();
      response.writeHead(401).end();
      return;
    }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        accepted = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.writeHead(202, { "content-type": "application/json" });
        response.end(JSON.stringify({ kind: accepted.kind, eventRef: "fixture:terminal-event", attemptId: "fixture:attempt" }));
      } catch {
        response.writeHead(400).end();
      }
    });
  };
  return {
    token,
    handleRequest,
    received: () => accepted,
    checkpointCount: () => checkpointCount,
  };
}

/** Listen on an ephemeral loopback port and expose fixture observations plus explicit server cleanup. */
export async function startTerminalBridge() {
  const fixture = createTerminalBridgeFixture();
  const server = createServer(fixture.handleRequest);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("ACP_RUNTIME_TERMINAL_BRIDGE_UNAVAILABLE");
  }
  return {
    token: fixture.token,
    url: `http://127.0.0.1:${address.port}`,
    received: fixture.received,
    checkpointCount: fixture.checkpointCount,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
