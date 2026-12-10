/** ADR-262: several MCP clients in one host may reuse a request ID; the gateway serves both and cancels by ID. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { HttpMcpGateway } from "../../../../dist/infrastructure/runtime/http-mcp-gateway.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** One JSON-RPC tools/call over the stateless Streamable HTTP transport. */
function call(url, headers, id, name = "slow") {
  return fetch(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }) });
}

/** Run the gateway request-identity contract. */
export async function verifyContract() {
  await assertContractCase("ADR-262: the gateway serves two in-flight requests that share an ID, and a cancel reaches them", async () => {
  const gateway = new HttpMcpGateway();
  const signals = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const input = {
    context: { projectId: "project-1", runtimeSessionId: "host-1", configurationVersion: 1 },
    connection: { id: "mcp_external", discovery: { name: "external", version: "1", capabilities: { tools: true } } },
    async execute(method, _params, signal) {
      signals.push(signal);
      if (method === "tools/list") return { tools: [] };
      await Promise.race([gate, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      return { content: [{ type: "text", text: signal.aborted ? "aborted" : "done" }] };
    },
  };
  const http = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    await gateway.handle(request, response, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined, input);
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  try {
    const first = call(url, {}, 7);
    const second = call(url, {}, 7);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(signals.length, 2, "both requests reached the upstream");
    const cancel = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }) });
    assert.ok(cancel.status < 300);
    assert.ok(signals.every((signal) => signal.aborted), "the cancel aborts in-flight requests with that ID");
    release();
    await Promise.allSettled([first, second]);
  } finally {
    release();
    http.close();
    http.closeAllConnections();
  }
  });
}
