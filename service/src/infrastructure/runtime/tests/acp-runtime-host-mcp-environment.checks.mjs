/** Checks GitHub relay authority without forwarding provider credentials. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { runtimeGitHubServers } from "../../../../../integrations/acp/runtime-host/runtime-github-server.js";
import { copilotMcpConfiguration } from "../../../../../integrations/acp/runtime-host/copilot-adapter.js";
import { githubConnectionTool, githubPublicationTools, githubPublicationRequest } from "../../../../../integrations/acp/runtime-host/github-publication-tools.js";
import { createGitHubRelayHandlers, githubBootstrapTools, githubUpstreamToolNames } from "../../../../../integrations/acp/runtime-host/github-tool-catalog.js";
import { ProjectGitHubService } from "../../../../dist/application/index.js";
import { GITHUB_TOOL_NAMES, ProjectGitHubError } from "../../../../dist/domain/index.js";
import { buildHttpServer, registerProjectGitHubRoutes, registerProjectGitHubPublicationRoutes } from "../../../../dist/transport/index.js";
import { FakeEventStore, FakeProjectGitHubGateway } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercises static discovery, per-call authority, write deduplication, publication routing, and bounded unknown outcomes. */
export async function verifyContract() {
  await assertContractCase("ADR-234/NFR-SEC-001: a consultation reader gets no GitHub relay", () => {
    const reader = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100", ORCHESTRA_AGENT_BRIDGE_TOKEN: "reader-token",
      ORCHESTRA_AGENT_BRIDGE_ROLE: "reader", ORCHESTRA_MANAGER_COMMANDS: "1", ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH: "1" };
    assert.deepEqual(runtimeGitHubServers({ baseUrl: "http://127.0.0.1:48000", token: "scoped-loopback-capability", environment: reader }), []);
  });
  await assertContractCase("FR-GIT-006: runtime GitHub relay forwards only attempt authority and no GitHub credential", () => {
    assert.deepEqual(runtimeGitHubServers({ baseUrl: "http://127.0.0.1:48000", token: "scoped-loopback-capability", environment: {} }), []);
    const servers = runtimeGitHubServers({ baseUrl: "http://127.0.0.1:48000", token: "scoped-loopback-capability", environment: {
      ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100", ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-capability",
      GITHUB_TOKEN: "forbidden-canary", GITHUB_PERSONAL_ACCESS_TOKEN: "forbidden-canary", ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN: "forbidden-canary",
    } });
    assert.equal(servers[0].name, "github");
    assert.equal(servers[0].type, "http");
    assert.equal(servers[0].headers.length, 1);
    assert.ok(!JSON.stringify(servers).includes("forbidden-canary"));
    const config = copilotMcpConfiguration({ name: "orchestra", type: "http", url: "http://127.0.0.1:48000/orchestra", headers: [] }, servers);
    assert.equal(config.mcpServers.github.type, "http");
    assert.equal(config.mcpServers.github.headers.Authorization, "Bearer scoped-loopback-capability");
    assert.ok(!JSON.stringify(config).includes("attempt-capability"));
    assert.equal(githubConnectionTool.annotations.readOnlyHint, true);
    assert.deepEqual(githubPublicationTools.map(({ name }) => name), ["orchestra_publish_revision", "orchestra_reconcile_publication", "orchestra_retry_publication"]);
    const body = { command: { operationId: "publish:one" }, expectedJournalVersion: 2, idempotencyKey: "reconcile:one" };
    assert.deepEqual(githubPublicationRequest("orchestra_reconcile_publication", body), { path: "/agent/v1/github/publications/publish%3Aone/reconcile", body, key: "reconcile:one" });
    assert.throws(() => githubPublicationRequest("orchestra_retry_publication", { command: { operationId: "../../escape" } }));
  });
  await assertContractCase("FR-GIT-006/NFR-SEC-001/NFR-REL-003: static discovery survives inactive, active and revoked turns without relisting", async () => {
    assert.deepEqual(githubUpstreamToolNames, GITHUB_TOOL_NAMES);
    const expectedNames = ["orchestra_github_connection", "orchestra_github_tools", "orchestra_github_call",
      "orchestra_publish_revision", "orchestra_reconcile_publication", "orchestra_retry_publication"];
    const bootstrap = githubBootstrapTools();
    assert.deepEqual(bootstrap.map(({ name }) => name), expectedNames);
    assert.ok(bootstrap.every(({ description }) => description.includes("visibility is not authorization")));
    bootstrap[0].name = "mutated";
    assert.deepEqual(githubBootstrapTools().map(({ name }) => name), expectedNames);
    let id = 0;
    const ids = { nextId: () => `relay:${++id}` };

    /** Hashes relay request identities for durable service receipt checks. */
    const digest = (value) => createHash("sha256").update(value).digest("hex");
    const human = { tenantId: "tenant", projectId: "project", actorId: "owner", correlationId: "relay-test" };
    const gateway = new FakeProjectGitHubGateway();
    gateway.catalog = ["get_file_contents", "issue_write", "create_pull_request"].map((name) => ({
      name, description: "Official-schema fixture", inputSchema: { type: "object", properties: { owner: { type: "string" } } },
    }));
    const service = new ProjectGitHubService({ events: new FakeEventStore(), gateway, ids, digest,
      clock: { now: () => "2026-09-10T00:00:00.000Z" } });
    let active = false;
    let unavailable = false;
    let readOnly = true;
    let githubOperations = [];
    const requests = [];
    const publications = [];

    /** Returns the current attempt grant; its validator observes revocation at call time. */
    const agent = async () => ({ ...human, actorId: "agent", workItemId: "task", attemptId: "attempt", fence: 1,
      readOnly, githubOperations, /** Rejects the scripted attempt after its authority is revoked. */
      async validate() { if (!active) throw new ProjectGitHubError("GITHUB_AUTHORITY_CHANGED"); } });
    const server = await buildHttpServer({ requestIds: ids, correlationIds: ids,
      authenticator: { /** Supplies a fixed authenticated attempt subject to the in-process HTTP server. */
      async authenticate() { return { status: "authenticated",
        subject: { tenantId: "tenant", subjectId: "agent", method: "agentAttempt" } }; } },

      /** Wires the real GitHub routes to the in-memory service and a recording publication stub. */
      registerRoutes(instance) {
        registerProjectGitHubRoutes(instance, { service, digest, agent, publicationTools: true, human: async () => undefined });
        registerProjectGitHubPublicationRoutes(instance, { agent, service: { /** Records publication arguments and returns a scripted journal outcome. */
        async execute(...args) {
          publications.push(args); return { operationId: args[1].operationId, version: 2, status: "notApplied" };
        } } });
      },
    });

    /** Injects relay calls through the HTTP routes and can simulate an unavailable transport. */
    const request = async (path, body, key = body?.idempotencyKey, timeout) => {
      requests.push({ path, body, key, timeout });
      if (unavailable) throw new Error("provider-secret-canary https://private.invalid C:\\private");
      const response = await server.inject({ method: body === undefined ? "GET" : "POST", url: path,
        headers: { authorization: "attempt", ...(key === undefined ? {} : { "idempotency-key": key }) },
        ...(body === undefined ? {} : { payload: body }) });
      const value = response.json();
      if (response.statusCode >= 400) throw new Error(value.code);
      return value;
    };

    /** Creates a relay with stable attempt identity and deterministic request IDs. */
    const relay = () => createGitHubRelayHandlers({ request, token: "stable-attempt-capability", randomId: ids.nextId });
    const current = relay();

    /** Calls the selected relay handler with MCP tool-call parameters. */
    const invoke = (name, args = {}, handler = current) => handler.callTool({ params: { name, arguments: args } });

    /** Routes an upstream tool through the generic GitHub call wrapper. */
    const wrapped = (name, args, handler) => invoke("orchestra_github_call", { name, arguments: args }, handler);

    /** Requires an MCP error result and extracts its bounded textual code. */
    const errorCode = (result) => { assert.equal(result.isError, true); return result.content[0].text; };
    const read = { owner: "example", repo: "source", path: "README.md" };
    const write = { owner: "example", repo: "source", method: "create", title: "Task output" };

    /** Selects actual upstream tool invocations from gateway observations. */
    const gatewayCalls = () => gateway.calls.filter(({ operation }) => operation === "call");
    try {
      unavailable = true;
      assert.deepEqual((await current.listTools()).tools.map(({ name }) => name), expectedNames);
      assert.equal(requests.length, 0, "MCP initialization/catalog never consults service or credentials");
      assert.equal(gateway.calls.length, 0);
      unavailable = false;
      assert.equal(errorCode(await invoke("orchestra_github_tools")), "GITHUB_AUTHORITY_CHANGED");
      assert.equal(errorCode(await wrapped("get_file_contents", read)), "GITHUB_AUTHORITY_CHANGED");
      assert.equal(gateway.calls.length, 0);
      active = true;
      assert.deepEqual(JSON.parse((await invoke("orchestra_github_tools")).content[0].text).tools, []);
      await service.connect({ expectedVersion: 0, idempotencyKey: "connect", idempotencyFingerprint: "connect",
        repository: { owner: "example", name: "source" }, credentialRef: "a1234567-1234-4123-8123-123456789abc", vaultVersion: 1 }, human);
      gateway.catalog = gateway.catalog.filter(({ name }) => name === "get_file_contents");
      const catalog = JSON.parse((await invoke("orchestra_github_tools")).content[0].text);
      assert.deepEqual(catalog.tools.map(({ name }) => name), ["get_file_contents"]);
      assert.deepEqual(catalog.tools[0].inputSchema, gateway.catalog[0].inputSchema, "upstream schemas stay authoritative");
      assert.equal(catalog.publicationAllowed, false);
      const metadata = JSON.parse((await invoke("orchestra_github_connection")).content[0].text);
      assert.equal(metadata.credentialRef, undefined);
      assert.equal(metadata.vaultVersion, undefined);
      assert.equal((await wrapped("get_file_contents", read)).isError, undefined);
      assert.equal(errorCode(await wrapped("issue_write", write)), "GITHUB_OPERATION_FORBIDDEN");
      assert.equal(errorCode(await invoke("orchestra_publish_revision", {})), "GITHUB_PUBLICATION_AUTHORITY_REQUIRED");
      readOnly = false;
      assert.equal(errorCode(await wrapped("issue_write", write)), "GITHUB_OPERATION_FORBIDDEN");
      githubOperations = ["issuesWrite", "repositoryPublish"];
      gateway.catalog.push({ name: "issue_write", description: "Official-schema fixture", inputSchema: { type: "object", properties: {} } });
      assert.deepEqual(JSON.parse((await invoke("orchestra_github_tools")).content[0].text).tools.map(({ name }) => name), ["get_file_contents", "issue_write"]);
      const beforeDenied = gatewayCalls().length;
      assert.equal(errorCode(await wrapped("issue_write", { ...write, repo: "foreign" })), "GITHUB_REPOSITORY_SCOPE_MISMATCH");
      assert.equal(gatewayCalls().length, beforeDenied);
      const beforeUnknown = requests.length;
      for (const [name, args] of [["unknown_tool", {}], ["orchestra_github_call", { name: "push_files", arguments: {} }],
        ["orchestra_github_call", { name: "issue_write", arguments: null }], ["orchestra_github_call", { name: "issue_write", arguments: {}, extra: true }],
        ["orchestra_github_tools", { token: "never-forward" }]]) assert.equal((await invoke(name, args)).isError, true);
      assert.equal(requests.length, beforeUnknown, "unknown names and malformed dispatch never cross HTTP");
      await wrapped("issue_write", write);
      await invoke("issue_write", { title: write.title, method: write.method, repo: write.repo, owner: write.owner });
      await wrapped("issue_write", write, relay());
      const writes = requests.filter(({ body }) => body?.name === "issue_write" && body.arguments.repo === "source").slice(-3);
      assert.equal(new Set(writes.map(({ key }) => key)).size, 1, "wrapper/alias/restart share write identity");
      assert.equal(gatewayCalls().length, beforeDenied + 1, "durable service receipt prevents repeated writes");
      await wrapped("get_file_contents", read);
      await invoke("get_file_contents", read, relay());
      const reads = requests.filter(({ body }) => body?.name === "get_file_contents");
      assert.equal(new Set(reads.map(({ key }) => key)).size, reads.length);
      const command = { operationId: "publish:one", expectedConnectionVersion: 1, repositoryId: "repo:1", repositoryGeneration: 1,
        source: { kind: "candidate", candidateId: "candidate:1", commitSha: "a".repeat(40) }, branch: "agent/result", expectedRemoteCommit: null };
      await invoke("orchestra_publish_revision", command);
      for (const action of ["reconcile", "retry"]) {
        await invoke(`orchestra_${action}_publication`, { command, expectedJournalVersion: 2, idempotencyKey: `publication:${action}` });
        assert.equal(requests.at(-1).path, `/agent/v1/github/publications/publish%3Aone/${action}`);
        assert.equal(requests.at(-1).timeout, 210_000);
      }
      assert.deepEqual(publications.map(([action]) => action), ["publish", "reconcile", "retry"]);
      active = false;
      const beforeRevoked = gatewayCalls().length;
      assert.equal(errorCode(await wrapped("get_file_contents", read)), "GITHUB_AUTHORITY_CHANGED");
      assert.equal(errorCode(await invoke("orchestra_github_tools")), "GITHUB_AUTHORITY_CHANGED");
      assert.equal(gatewayCalls().length, beforeRevoked);
      active = true;
      unavailable = true;
      const beforeOutage = requests.length;
      assert.equal(errorCode(await wrapped("issue_write", { ...write, title: "new operation" })), "GITHUB_OPERATION_OUTCOME_UNKNOWN");
      assert.equal(requests.length, beforeOutage + 1, "unknown outcome is returned once without hidden retry");
    } finally { await server.close(); }
  });
}
