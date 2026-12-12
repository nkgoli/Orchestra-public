/** Provider-account route contracts with a synthetic account service and no provider login or discovery. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildHttpServer,
  registerProviderAccountRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Check human-only access, passive reads, bounded model filters, explicit refresh and exact preference commands. */
export async function verifyContract() {
  /** Return detached account metadata and record cached-only reads. */
  const projection = {
    id: "provider-accounts:local-user",
    tenantId: "local",
    subjectId: "local-user",
    version: 0,
    profiles: [],
    drivers: [],
    launchability: [],
  };

  /** Build the route server with a selected identity, permission result and operation capture list. */
  async function harness(method, permitted = true, received = []) {
    let serial = 0;
    return await buildHttpServer({
      authenticator: {

        /** Return the selected fixture authentication method without contacting an identity provider. */
        async authenticate() {
          return {
            status: "authenticated",
            subject: { tenantId: "local", subjectId: "local-user", method },
          };
        },
      },
      requestIds: { nextId: () => `request-${++serial}` },
      correlationIds: { nextId: () => `correlation-${++serial}` },

      /** Bind account routes to the synthetic service and configurable human permission. */
      registerRoutes(server) {
        registerProviderAccountRoutes(server, {
          service: {

            /** Return detached account metadata and record cached-only reads. */
            async projection(_authority, options) { if (options?.cachedOnly) received.push({ cachedOnly: true }); return structuredClone(projection); },
            /** Capture validated filters, or expose a simulated rate-limit cause. */
            async browseModels(query) {
              if (query.query === "fixture-error") throw new Error("OPENROUTER_MODEL_DISCOVERY_HTTP_429");
              received.push({ browse: query });
              return { models: [], totalCount: 0, observedAt: "2026-09-14T00:00:00.000Z" };
            },

            /** Record an explicit refresh and return the fixed account projection. */
            async refreshProjection() { received.push({ refresh: true }); return structuredClone(projection); },

            /** Capture the validated versioned preference command. */
            async setModelPreferences(command) { received.push(command); },

            /** Reject unexpected account creation in these read/preference cases. */
            async create() { throw new Error("unexpected create"); },

            /** Reject unexpected login startup in the route fixture. */
            async beginLogin() { throw new Error("unexpected begin"); },

            /** Reject an unexpected login-state mutation. */
            async markAwaitingHuman() { throw new Error("unexpected awaiting"); },

            /** Reject unexpected account verification startup. */
            async startVerification() { throw new Error("unexpected verification start"); },

            /** Reject unexpected verification completion. */
            async completeVerification() { throw new Error("unexpected verification completion"); },

            /** Reject unexpected login cancellation. */
            async cancelLogin() { throw new Error("unexpected cancel"); },

            /** Reject unexpected credential attachment. */
            async attachCredential() { throw new Error("unexpected credential"); },

            /** Reject unexpected account disconnection. */
            async disconnect() { throw new Error("unexpected disconnect"); },

            /** Reject unexpected account removal. */
            async remove() { throw new Error("unexpected remove"); },

            /** ADR-419: record a sign-in start, or report one already running for the agent. */
            beginAgentSignIn(runtimeKind, _authority, account) {
              if (received.some((entry) => entry.signIn === runtimeKind && entry.account === account)) {
                throw Object.assign(new Error("running"), { name: "AgentSignInConflictError" });
              }
              received.push({ signIn: runtimeKind, ...(account === undefined ? {} : { account }) });
            },

            /** ADR-419: record a cancelled sign-in. */
            cancelAgentSignIn(runtimeKind, account) { received.push({ cancel: runtimeKind, ...(account === undefined ? {} : { account }) }); },

            /** ADR-419: record a sign-out, or report a service without connector sign-in. */
            async signOutAgent(runtimeKind, _authority, account) {
              if (runtimeKind === "claude-code-cli" && received.some((entry) => entry.unavailable)) {
                throw Object.assign(new Error("AGENT_SIGN_IN_UNAVAILABLE"), { name: "ProviderAccountDriverError" });
              }
              received.push({ signOut: runtimeKind, ...(account === undefined ? {} : { account }) });
            },
          },
          fingerprint: (value) => createHash("sha256").update(value).digest("hex"),
          authorizer: { authorize: () => permitted },
        });
      },
    });
  }

  await assertContractCase("ADR-119/UI-157: local human session can read provider metadata", async () => {
    const server = await harness("localSession");
    const response = await server.inject({
      method: "GET",
      url: "/settings/provider-accounts",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), projection);
    await server.close();
  });

  await assertContractCase("UI-157/FR-RUNTIME-006: model browsing is authenticated and accepts bounded read-only filters", async () => {
    const url = "/settings/provider-accounts/openrouter/models?sort=pricing-low-to-high&capability=tools&query=maker%2Fexact&offset=20";
    const received = []; const server = await harness("localSession", true, received);
    try {
      const response = await server.inject({ method: "GET", url });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(received, [{ browse: { sort: "pricing-low-to-high", capability: "tools", query: "maker/exact", offset: 20 } }]);
      for (const invalid of [url + "&host=https://example.invalid", url.replace("offset=20", "offset=-1"),
        url.replace("offset=20", "offset=4097"), url.replace("capability=tools", "capability=certified"),
        url.replace("pricing-low-to-high", "unknown"), url.replace("maker%2Fexact", "x".repeat(129))]) {
        assert.equal((await server.inject({ method: "GET", url: invalid })).statusCode, 400);
      }
      assert.equal(received.length, 1);
      const failed = await server.inject({ method: "GET", url: url.replace("maker%2Fexact", "fixture-error") });
      assert.equal(failed.statusCode, 503); assert.equal(failed.json().code, "OPENROUTER_MODEL_DISCOVERY_HTTP_429");
    } finally { await server.close(); }
    for (const [method, allowed] of [["agentAttempt", true], ["localSession", false]]) {
      const calls = []; const denied = await harness(method, allowed, calls);
      try { assert.equal((await denied.inject({ method: "GET", url })).statusCode, method === "agentAttempt" ? 404 : 403); assert.equal(calls.length, 0); }
      finally { await denied.close(); }
    }
  });

  await assertContractCase("UI-157/NFR-SEC-001: saved provider reads use the passive authenticated projection", async () => {
    for (const permitted of [true, false]) {
      const received = []; const server = await harness("localSession", permitted, received);
      try {
        const response = await server.inject({ method: "GET", url: "/settings/provider-accounts/saved" });
        assert.equal(response.statusCode, permitted ? 200 : 403);
        assert.deepEqual(received, permitted ? [{ cachedOnly: true }] : []);
      } finally { await server.close(); }
    }
  });

  await assertContractCase("ADR-119/NFR-SEC-001: an agent attempt cannot read or mutate provider accounts", async () => {
    const server = await harness("agentAttempt");
    for (const request of [
      { method: "GET", url: "/settings/provider-accounts" },
      { method: "GET", url: "/settings/provider-accounts/saved" },
      { method: "POST", url: "/settings/provider-accounts/refresh", payload: {} },
      { method: "POST", url: "/settings/provider-accounts/model-preferences", payload: {} },
      {
        method: "POST",
        url: "/settings/provider-accounts",
        payload: {
          expectedVersion: 0,
          idempotencyKey: "provider-create:1",
          providerKind: "openai",
          runtimeKind: "codex-cli",
          label: "Codex",
          accountHint: null,
          authenticationMethod: "oauth",
          driverId: "codex.subscription",
        },
      },
    ]) {
      const response = await server.inject(request);
      assert.equal(response.statusCode, 404, response.body);
      assert.equal(response.json().code, "RESOURCE_NOT_FOUND");
    }
    await server.close();
  });

  await assertContractCase("ADR-141/UI-157: explicit provider refresh is human-only and body-free", async () => {
    const server = await harness("localSession");
    const response = await server.inject({
      method: "POST",
      url: "/settings/provider-accounts/refresh",
      payload: {},
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), projection);

    const rejected = await server.inject({
      method: "POST",
      url: "/settings/provider-accounts/refresh",
      payload: { providerUrl: "https://example.invalid" },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.json().code, "PROVIDER_ACCOUNT_REQUEST_INVALID");
    await server.close();
  });

  await assertContractCase("P10MODELS-01/UI-157: global refresh has no provider selector and preserves native model IDs", async () => {
    const received = [];
    const server = await harness("localSession", true, received);
    const refreshed = await server.inject({ method: "POST", url: "/settings/provider-accounts/refresh", payload: {} });
    assert.equal(refreshed.statusCode, 200, refreshed.body);
    assert.deepEqual(received, [{ refresh: true }]);
    for (const payload of [{ runtimeKind: "codex-cli" }, { runtimeKind: "claude-code-cli" }, { runtimeKind: "github-copilot-cli" }, { command: "arbitrary" }]) {
      assert.equal((await server.inject({ method: "POST", url: "/settings/provider-accounts/refresh", payload })).statusCode, 400);
    }
    const saved = await server.inject({ method: "POST", url: "/settings/provider-accounts/model-preferences", payload: {
      runtimeKind: "claude-code-cli", expectedVersion: 0, idempotencyKey: "live-models", enabledModelIds: ["claude-fable-5-1[1m]"], defaultModelId: "claude-fable-5-1[1m]",
    } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(received[1].defaultModelId, "claude-fable-5-1[1m]");
    await server.close();
  });

  await assertContractCase("ADR-119/NFR-REL-001: mutation accepts only exact fenced input", async () => {
    const server = await harness("localSession");
    const response = await server.inject({
      method: "POST",
      url: "/settings/provider-accounts",
      payload: {
        expectedVersion: 0,
        idempotencyKey: "provider-create:1",
        providerKind: "openai",
        runtimeKind: "codex-cli",
        label: "Codex",
        accountHint: null,
        authenticationMethod: "oauth",
        driverId: "codex.subscription",
        command: "codex login",
      },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, "PROVIDER_ACCOUNT_REQUEST_INVALID");
    await server.close();
  });

  await assertContractCase("P10PA-05/STAFF-101: model preferences require human authority, exact versioned input and bounded model IDs", async () => {
    const received = [];
    const server = await harness("localSession", true, received);
    const payload = { expectedVersion: 0, idempotencyKey: "models:one", runtimeKind: "nvidia-kimi-api", enabledModelIds: ["moonshotai/kimi-k3"], defaultModelId: "moonshotai/kimi-k3" };
    const response = await server.inject({ method: "POST", url: "/settings/provider-accounts/model-preferences", payload });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(received[0].enabledModelIds, payload.enabledModelIds);
    assert.match(received[0].idempotencyFingerprint, /^[a-f0-9]{64}$/);
    for (const invalid of [
      { ...payload, token: "forbidden" }, { ...payload, expectedVersion: -1 },
      { ...payload, runtimeKind: "unknown-local" }, { ...payload, enabledModelIds: ["model;command"] },
      { ...payload, enabledModelIds: [] }, { ...payload, defaultModelId: "x".repeat(129) },
    ]) {
      const rejected = await server.inject({ method: "POST", url: "/settings/provider-accounts/model-preferences", payload: invalid });
      assert.equal(rejected.statusCode, 400, rejected.body);
    }
    assert.equal(received.length, 2);
    assert.deepEqual(received[1], { cachedOnly: true }, "saving models returns without global discovery");
    for (const runtimeKind of ["ollama-local", "openrouter-api"]) {
      const selected = { ...payload, runtimeKind, enabledModelIds: [], defaultModelId: "" };
      const result = await server.inject({ method: "POST", url: "/settings/provider-accounts/model-preferences", payload: selected });
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(received.at(-2).enabledModelIds, []);
      assert.equal(received.at(-2).runtimeKind, runtimeKind);
      assert.deepEqual(received.at(-1), { cachedOnly: true });
    }
    await server.close();
    const denied = await harness("localSession", false);
    assert.equal((await denied.inject({ method: "POST", url: "/settings/provider-accounts/model-preferences", payload })).statusCode, 403);
    await denied.close();
  });

  await assertContractCase("ADR-419/NFR-SEC-001: agent sign-in routes are human-only, body-free and name only Codex or Claude Code", async () => {
    const received = [];
    const server = await harness("localSession", true, received);
    try {
      const started = await server.inject({ method: "POST", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: {} });
      assert.equal(started.statusCode, 202, started.body);
      assert.deepEqual(started.json(), projection, "the answer is the saved projection; its card carries the sign-in");
      assert.deepEqual(received, [{ signIn: "codex-cli" }, { cachedOnly: true }]);
      const again = await server.inject({ method: "POST", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: {} });
      assert.equal(again.statusCode, 409);
      assert.equal(again.json().code, "AGENT_SIGN_IN_IN_PROGRESS");
      const cancelled = await server.inject({ method: "DELETE", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: {} });
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      const signedOut = await server.inject({ method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-out", payload: {} });
      assert.equal(signedOut.statusCode, 200, signedOut.body);
      assert.deepEqual(received.filter((entry) => !entry.cachedOnly).slice(1), [{ cancel: "codex-cli" }, { signOut: "claude-code-cli" }]);
      received.push({ unavailable: true });
      const unavailable = await server.inject({ method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-out", payload: {} });
      assert.equal(unavailable.statusCode, 503);
      assert.equal(unavailable.json().code, "AGENT_SIGN_IN_UNAVAILABLE");
      const before = received.length;
      for (const request of [
        { method: "POST", url: "/settings/provider-accounts/agents/github-copilot-cli/sign-in", payload: {} },
        { method: "POST", url: "/settings/provider-accounts/agents/muse-code-cli/sign-out", payload: {} },
        { method: "POST", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: { command: "codex login" } },
        { method: "POST", url: "/settings/provider-accounts/agents/codex-cli/sign-out", payload: { methodId: "chat-gpt" } },
        { method: "DELETE", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: { sessionId: "x" } },
        // ADR-496: the one separate account is named exactly; nothing else, and never a key, rides along.
        { method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-in", payload: { account: "bedrock" } },
        { method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-in", payload: { account: "anthropicApi", apiKey: "sk-ant-x" } },
        { method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-out", payload: { account: null } },
      ]) {
        const rejected = await server.inject(request);
        assert.equal(rejected.statusCode, 400, `${request.url}: ${rejected.body}`);
        assert.equal(rejected.json().code, "PROVIDER_ACCOUNT_REQUEST_INVALID");
      }
      assert.equal(received.length, before, "a refused request reaches no connector");
      const api = await server.inject({ method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-in",
        payload: { account: "anthropicApi" } });
      assert.equal(api.statusCode, 202, api.body);
      const apiCancelled = await server.inject({ method: "DELETE", url: "/settings/provider-accounts/agents/claude-code-cli/sign-in",
        payload: { account: "anthropicApi" } });
      assert.equal(apiCancelled.statusCode, 200, apiCancelled.body);
      assert.deepEqual(received.filter((entry) => entry.account !== undefined), [
        { signIn: "claude-code-cli", account: "anthropicApi" }, { cancel: "claude-code-cli", account: "anthropicApi" },
      ], "the separate account reaches the service by name");
    } finally { await server.close(); }
    for (const [method, permitted, status] of [["agentAttempt", true, 404], ["localSession", false, 403]]) {
      const calls = [];
      const denied = await harness(method, permitted, calls);
      try {
        for (const request of [
          { method: "POST", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: {} },
          { method: "DELETE", url: "/settings/provider-accounts/agents/codex-cli/sign-in", payload: {} },
          { method: "POST", url: "/settings/provider-accounts/agents/claude-code-cli/sign-out", payload: {} },
        ]) assert.equal((await denied.inject(request)).statusCode, status, `${method}: ${request.url}`);
        assert.deepEqual(calls, [], "no sign-in starts without the local human's authority");
      } finally { await denied.close(); }
    }
  });
}
