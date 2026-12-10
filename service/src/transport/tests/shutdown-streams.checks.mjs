/** Real TCP regression for subscriptions that kept an idle service alive during refresh. */
import assert from "node:assert/strict";
import { HttpMcpGateway } from "../../../dist/infrastructure/runtime/http-mcp-gateway.js";
import { registerMcpAgentRoutes } from "../../../dist/transport/mcp-agent-routes.js";
import { buildHttpServer, createLocalSessionAuthenticator, listenLocal, registerRealtimeRoutes } from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Keep MCP and event subscriptions open while proving a pending ordinary request completes. */
export async function verifyContract() {
  await assertContractCase("P10SERVICEREFRESH-03/NFR-REL-001: shutdown closes MCP and event readers while commands drain", async () => {
    const token = "shutdown-fixture-session-at-least-thirty-two-bytes";
    const readers = [];
    const feedSignals = [];
    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const preClosing = Promise.withResolvers();
    const delayedConfiguration = Promise.withResolvers();
    const delayedEntered = Promise.withResolvers();
    let slowConfiguration = false;
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: token, tenantId: "local", subjectId: "human" }),
      requestIds: { nextId: () => "req" }, correlationIds: { nextId: () => "corr" },
      registerRoutes(app) {
        registerMcpAgentRoutes(app, {
          async configuration() {
            if (slowConfiguration) { delayedEntered.resolve(); await delayedConfiguration.promise; }
            return { projectId: "p", configuration: { version: 0, connections: [{ id: "mcp_test", enabled: true,
              discovery: { name: "test", version: "1", capabilities: { tools: true } } }] } };
          },
          async execution() { return { projectId: "p" }; },
          connections: {}, desktop: {}, gateway: new HttpMcpGateway(),
        });
        registerRealtimeRoutes(app, {
          snapshots: {}, sessions: { async *stream({ signal }) {
            feedSignals.push(signal);
            yield { event: "heartbeat" };
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
          } },
        });
        app.post("/pending-command", async () => { entered.resolve(); await pending.promise; return { saved: true }; });
        app.addHook("preClose", async () => { preClosing.resolve(); });
      },
    });
    const { port } = await listenLocal(server);
    const base = `http://127.0.0.1:${port}`;
    const headers = { "x-orchestra-session": token, "x-orchestra-mcp-runtime-session": "a".repeat(32), Accept: "text/event-stream" };
    let deadline;
    try {
      for (const path of ["/agent/v1/mcp/mcp_test", "/projects/p/events", "/runs/r/events"]) {
        const response = await fetch(base + path, { headers });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type"), /text\/event-stream/u);
        // Consume until closure, handling the expected socket end without unhandled rejections.
        readers.push(response.text().then(() => "closed", () => "closed"));
      }
      const command = fetch(base + "/pending-command", { method: "POST", headers });
      await entered.promise;
      // Exercise a GET admitted before shutdown that would reach the gateway after it begins.
      slowConfiguration = true;
      const lateReader = fetch(base + "/agent/v1/mcp/mcp_test", { headers }).then(response => response.text()).catch(() => "closed");
      readers.push(lateReader);
      await delayedEntered.promise;
      const closed = server.close();
      await preClosing.promise;
      delayedConfiguration.resolve();
      pending.resolve();
      const result = await command;
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { saved: true });
      await Promise.race([
        Promise.all([closed, ...readers]),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("shutdown left read streams open")), 2_000); }),
      ]);
      assert.equal(feedSignals.length, 2);
      assert.ok(feedSignals.every(signal => signal.aborted), "event producers stop before store closure");
    } finally {
      clearTimeout(deadline);
      delayedConfiguration.resolve(); pending.resolve();
      server.server.closeAllConnections();
      await server.close();
    }
  });
}
