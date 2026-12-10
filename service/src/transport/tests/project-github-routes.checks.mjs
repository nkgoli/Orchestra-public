/** GitHub route contracts with fake GitHub operations and no external account or repository access. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildHttpServer, registerProjectGitHubRoutes } from "../../../dist/transport/index.js";
import { ProjectGitHubService } from "../../../dist/application/index.js";
import { FakeEventStore, FakeProjectGitHubGateway } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Check human connection management, exact-attempt tool admission, credential redaction and denied writes. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-006/NFR-SEC-001: GitHub connection is human-only and tool access is exact-attempt-only", async () => {
    let id = 0;
    const ids = { nextId: () => `id:${++id}` };

    /** Hash request data for the GitHub service fixture. */
    const digest = (value) => createHash("sha256").update(value).digest("hex");
    const authority = { tenantId: "tenant", projectId: "project", actorId: "owner", correlationId: "github-routes" };
    const gateway = new FakeProjectGitHubGateway();
    const service = new ProjectGitHubService({ events: new FakeEventStore(), gateway, clock: { now: () => "2026-09-10T00:00:00.000Z" }, ids, digest });
    const server = await buildHttpServer({ requestIds: ids, correlationIds: ids,
      authenticator: { /** Map fixture authorization values to human, agent-attempt or OIDC identities. */
      async authenticate(request) {
        const method = { human: "localSession", agent: "agentAttempt", oidc: "oidc" }[request.authorizationHeader];
        return method ? { status: "authenticated", subject: { tenantId: "tenant", subjectId: request.authorizationHeader, method } } : { status: "denied" };
      } },

      /** Attach GitHub routes to the real service and bounded fixture authorities. */
      registerRoutes(instance) {
        registerProjectGitHubRoutes(instance, { service, digest,

          /** Grant connection management only to the selected human and project. */
          async human(subject) { return subject.subjectId === "human" && subject.projectId === "project" ? authority : undefined; },

          /** Return an exact Task attempt with read-only GitHub access and no mutation operations. */
          async agent(subjectId) { assert.equal(subjectId, "agent"); return { ...authority, actorId: "agent", workItemId: "task", attemptId: "attempt", fence: 1, readOnly: true, githubOperations: [], validate: async () => {} }; },
        });
      },
    });
    try {
      const url = "/projects/project/github";
      const payload = { expectedVersion: 0, idempotencyKey: "connect", repository: { owner: "example", name: "source" }, credentialRef: "a1234567-1234-4123-8123-123456789abc", vaultVersion: 1 };

      /** Inject an authenticated GET using the selected fixture identity. */
      const get = (path, auth) => server.inject({ method: "GET", url: path, headers: { authorization: auth } });

      /** Submit a connection command with independently selectable body and header idempotency keys. */
      const post = (body, auth = "human", key = body.idempotencyKey) => server.inject({ method: "POST", url: `${url}/connect`, headers: { authorization: auth, "idempotency-key": key }, payload: body });
      assert.equal((await get(url, "human")).json().status, "disconnected");
      assert.equal((await get(url, "agent")).statusCode, 404);
      assert.equal((await get(url, "oidc")).statusCode, 403);
      assert.equal((await get("/projects/foreign/github", "human")).statusCode, 403);
      assert.deepEqual((await get(`${url}/cli-account`, "human")).json(), { status: "available", accountId: "123", accountLogin: "example" });
      assert.equal((await get(`${url}/cli-account`, "agent")).statusCode, 404);
      assert.equal((await get(`${url}/cli-account`, "oidc")).statusCode, 403);
      assert.equal((await get("/projects/foreign/github/cli-account", "human")).statusCode, 403);
      assert.equal((await post(payload, "human", "wrong")).statusCode, 400);
      assert.equal((await post({ ...payload, token: "forbidden" })).statusCode, 400);
      assert.equal((await post(payload)).statusCode, 200);
      assert.equal((await post(payload)).json().version, 1);
      assert.equal(gateway.calls.filter((entry) => entry.operation === "verify").length, 1);
      assert.equal((await get("/agent/v1/github/tools", "human")).statusCode, 403);
      assert.equal((await get("/agent/v1/github/tools", "agent")).statusCode, 200);
      assert.equal((await get("/agent/v1/github/tools", "agent")).json().publicationAllowed, false);

      const metadata = (await get("/agent/v1/github/connection", "agent")).json();
      assert.equal(metadata.version, 1);
      assert.deepEqual(metadata.repository, { owner: "example", name: "source" });
      assert.equal(metadata.credentialRef, undefined);
      assert.equal(metadata.vaultVersion, undefined);
      assert.deepEqual(metadata.githubOperations, []);
      const write = await server.inject({ method: "POST", url: "/agent/v1/github/call", headers: { authorization: "agent", "idempotency-key": "write" },
        payload: { idempotencyKey: "write", name: "issue_write", arguments: { owner: "example", repo: "source", method: "create", title: "denied" } } });
      assert.equal(write.statusCode, 403);
      assert.equal(gateway.calls.filter((entry) => entry.operation === "call").length, 0);
      const cliPayload = { expectedVersion: 1, idempotencyKey: "cli-connect", repository: payload.repository,
        authentication: "githubCli", accountId: "123", accountLogin: "example" };
      assert.equal((await post({ ...cliPayload, credentialRef: payload.credentialRef, vaultVersion: 1 })).statusCode, 400);
      assert.equal((await post({ ...cliPayload, token: "forbidden" })).statusCode, 400);
      assert.equal((await post(cliPayload)).statusCode, 200);

      const cliMetadata = (await get(url, "human")).json();
      assert.equal(cliMetadata.authentication, "githubCli");
      assert.equal(cliMetadata.accountId, "123");
      assert.equal(cliMetadata.credentialRef, undefined);
      assert.equal(cliMetadata.vaultVersion, undefined);
      assert.equal((await post(cliPayload)).json().version, 2);
    } finally { await server.close(); }
  });
}
