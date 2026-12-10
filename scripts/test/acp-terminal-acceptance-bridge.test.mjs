// Verifies that the ACP acceptance bridge converts terminal events into bounded typed outcomes without leaking provider content.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createTerminalBridgeFixture } from "../acp-terminal-acceptance-bridge.mjs";
import { withCollaborationCheckpoint } from "../../integrations/acp/managed-runtime/technical-collaboration.mjs";
import { deliverTerminalNotification } from "../../integrations/acp/managed-runtime/terminal-notification.mjs";
import { createOrchestraMcpServer } from "../../integrations/acp/managed-runtime/public-commentary-server.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

test("P10COP-01/FR-RUNTIME-005: live ACP fixture receives a no-peer completion without an inbox checkpoint", async () => {
  const bridge = fixtureTransport();
  const options = { base: bridge.url, token: bridge.token, fetchImpl: bridge.fetch };
  // Production registers notify_completion through this wrapper; since ADR-207 it reads no inbox first.
  const notify = withCollaborationCheckpoint("notify_completion",
    (input) => deliverTerminalNotification("completion", input, options), options);
  const summary = "@manager ACP terminal notification functional acceptance passed.";
  assert.deepEqual(await notify({ summary }), { kind: "submission" });
  assert.equal(bridge.checkpointCount(), 0);
  assert.equal(bridge.received().kind, "submission");
  assert.equal(bridge.received().summary, summary);
});

test("P10COP-01/FR-RUNTIME-005: fixture rejects missing authority and never grants peer operations", async () => {
  const bridge = fixtureTransport();
  for (const [route, token] of [
    ["/agent/v1/technical-collaboration/inbox", "wrong-token"],
    ["/agent/v1/updates", "wrong-token"],
    ["/agent/v1/technical-collaboration/ask", bridge.token],
  ]) {
    const response = await bridge.fetch(new URL(route, bridge.url), {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}",
    });
    assert.equal(response.status, 401);
  }
  assert.equal(bridge.checkpointCount(), 0);
  assert.equal(bridge.received(), undefined);
});

test("P10COMMITSUBMIT-01/FR-GIT-004: the advertised MCP schema accepts exact commits without paths and preserves delivery identity", async (t) => {
  const bridge = fixtureTransport(), oldEnvironment = {};
  const environment = { ORCHESTRA_AGENT_BRIDGE_URL: bridge.url, ORCHESTRA_AGENT_BRIDGE_TOKEN: bridge.token,
    ORCHESTRA_AGENT_BRIDGE_ROLE: "consultant" };
  for (const [key, value] of Object.entries(environment)) {
    oldEnvironment[key] = process.env[key]; process.env[key] = value;
  }
  t.mock.method(globalThis, "fetch", bridge.fetch);
  const server = createOrchestraMcpServer(), client = new Client({ name: "commit-report-contract", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    const tool = (await client.listTools()).tools.find(tool => tool.name === "notify_completion");
    const changeSchema = tool.inputSchema.properties.repositoryChanges;
    assert.ok(changeSchema.properties.commitSha);
    assert.ok(!changeSchema.required.includes("paths"));
    const input = { summary: "Finished and verified.", repositoryChanges: { mode: "commit", commitSha: "a".repeat(40) } };
    const result = await client.callTool({ name: tool.name, arguments: input });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /Completion notification accepted/u);
    assert.deepEqual(bridge.received().repositoryChanges, input.repositoryChanges);
    assert.equal(bridge.received().files, undefined);
    const identity = bridge.received().idempotencyKey;
    await client.callTool({ name: tool.name, arguments: input });
    assert.equal(bridge.received().idempotencyKey, identity);
    for (const repositoryChanges of [{ mode: "commit" }, { mode: "commit", commitSha: "main" },
      { mode: "keepUncommitted", commitSha: "a".repeat(40) }]) {
      const invalid = await client.callTool({ name: tool.name, arguments: { ...input, repositoryChanges } });
      assert.equal(invalid.isError, true, JSON.stringify(repositoryChanges));
      assert.equal(bridge.received().idempotencyKey, identity, "invalid reports do not reach submission");
    }
    const legacy = await client.callTool({ name: tool.name, arguments: { ...input,
      repositoryChanges: { mode: "commit", paths: ["source.ts"] } } });
    assert.equal(legacy.isError, undefined);
    assert.deepEqual(bridge.received().repositoryChanges.paths, ["source.ts"]);
  } finally {
    await client.close(); await server.close();
    for (const [key, value] of Object.entries(oldEnvironment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

// Exercise the real request handler without sockets, provider access, or timers.
function fixtureTransport() {
  const fixture = createTerminalBridgeFixture();
  return {
    ...fixture,
    url: "http://127.0.0.1:49152",
    fetch: async (url, init) => new Promise((resolve) => {
      const request = Readable.from([Buffer.from(init.body ?? "")]);
      request.method = init.method;
      request.url = new URL(url).pathname;
      request.headers = { authorization: init.headers.Authorization };
      let status;
      let headers;
      fixture.handleRequest(request, {

        /** Writes the scripted ACP response head to the transport fixture. */ writeHead(code, values) {
          status = code;
          headers = values;
          return this;
        },

        /** Ends the scripted transport response. */ end(body) { resolve(new Response(body ?? null, { status, headers })); },
      });
    }),
  };
}
