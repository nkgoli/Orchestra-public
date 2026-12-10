/** FR-RUNTIME-003: deterministic stdio ACP fixture; no network or model calls. */
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const sessionId = "fixture-provider-session";

const write = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (process.argv[2]) appendFileSync(process.argv[2], `${request.method}\n`);
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case "initialize":
      result = { protocolVersion: 1, agentInfo: { name: "orchestra-connection-fixture", version: "1" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } }, authMethods: [] };
      break;
    case "session/new":
      result = { sessionId };
      break;
    case "session/load":
    case "session/set_mode":
    case "session/close":
      result = {};
      break;
    case "session/prompt":
      write({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "session_info_update", _meta: { codex: { error: {
          willRetry: true, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          message: "private-error-canary", additionalDetails: "private-details-canary",
        } } },
      } } });
      write({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture-complete" },
      } } });
      result = { stopReason: "end_turn" };
      break;
    default:
      write({ id: request.id, error: { code: -32601, message: "Fixture method unsupported" } });
      return;
  }
  write({ id: request.id, result });
});
