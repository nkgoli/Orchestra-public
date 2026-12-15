/** Checks shared provider HTTP cancellation, route isolation, and parent-loss cleanup with stalled upstream fakes. */

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mock } from "node:test";
import { FakeStalledProviderHttp } from "../../../../../testkit/src/fake-provider-http.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { runOpenRouterProviderAdapter, runNvidiaKimiProviderAdapter, NVIDIA_KIMI_MODEL } from "../../../../dist/infrastructure/runtime/index.js";
import { startCustomModelAdapter } from "../../../../dist/infrastructure/runtime/custom-model-adapter.js";
import { startProviderHttpProxy, ProviderHttpError, providerRetryHeaders } from "../../../../dist/infrastructure/runtime/provider-http-proxy.js";

import { providerRetryResponseHeaders } from "../../../../../integrations/acp/runtime-host/runtime-service.js";

const routeToken = "provider-adapter-00000000-0000-4000-8000-000000000099";
const headers = { Authorization: "Bearer " + routeToken, "Content-Type": "application/json" };
/** Starts a local adapter for the chosen provider with scripted credentials and an injected upstream transport. */
async function start(provider, upstream) {
  const model = provider === "nvidia" ? NVIDIA_KIMI_MODEL : "test/model";
  if (provider === "custom") {
    const lease = await startCustomModelAdapter({ baseUrl: "http://127.0.0.1:8080/v1", modelId: model,
      upstreamModelId: "upstream", routeToken, fetchImpl: upstream.fetch });
    return { root: lease.baseUrl.slice(0, -3), done: lease.closed, model };
  }
  const ready = Promise.withResolvers(), stdin = new PassThrough();
  stdin.end(provider === "nvidia" ? "nvapi-fake-credential" : "sk-fake-credential");
  const done = (provider === "nvidia" ? runNvidiaKimiProviderAdapter : runOpenRouterProviderAdapter)("serve", {
    stdin, modelId: model, adapterInstanceId: routeToken, fetchImpl: upstream.fetch,
    stdout: { write: line => { ready.resolve(JSON.parse(String(line))); return true; } },
  });
  const announced = await Promise.race([ready.promise, done.then(() => { throw new Error("No readiness"); })]);
  return { root: "http://127.0.0.1:" + announced.port, done, model };
}
/** Exercises shutdown before headers, streamed disconnects, cross-origin denial, and idempotent cleanup across providers. */
export async function verifyContract() {
  for (const [values, expected] of [
    [{ "x-should-retry": "false", "retry-after": "60", "x-secret": "private" }, { "x-should-retry": "false", "retry-after": "60" }],
    [{ "x-should-retry": "true", "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, { "x-should-retry": "true", "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }],
    [{ "x-should-retry": "private", "retry-after": "https://private.invalid/value" }, {}],
    [{ "x-should-retry": "FALSE", "retry-after": "9".repeat(65) }, {}],
    [{ "retry-after": "-1" }, {}], [{ "retry-after": "1.5" }, {}],
    [{ "retry-after": "9999999999999999" }, {}], [{ "retry-after": "Wed, 32 Oct 2026 07:28:00 GMT" }, {}],
  ]) for (const project of [providerRetryHeaders, providerRetryResponseHeaders]) assert.deepEqual(project(new Headers(values)), expected);
  await assertContractCase("FR-RUNTIME-008: retry controls survive mapped provider errors without exposing arbitrary headers", async () => {
    let selected;
    const proxy = await startProviderHttpProxy({ routeToken,
      fetchImpl: async () => selected,
      route: () => ({ url: "http://fixture.invalid", method: "GET", headers: {}, mapResponse: async upstream => {
        if (upstream.status === 429) throw new ProviderHttpError(429, "FIXTURE_RATE_LIMITED");
        return Response.json({ error: { code: "FIXTURE_BUSY" } }, { status: 503 });
      } }), failure: () => ({ status: 502, code: "FIXTURE_FAILURE", message: "fixture failure" }) });
    try {
      for (const status of [429, 503]) {
        selected = Response.json({ error: { message: "private provider body" } }, { status,
          headers: { "x-should-retry": "false", "Retry-After": "60", "x-private": "private header" } });
        const result = await fetch(proxy.baseUrl, { headers });
        assert.equal(result.status, status);assert.equal(result.headers.get("x-should-retry"), "false");
        assert.equal(result.headers.get("retry-after"), "60");assert.equal(result.headers.get("x-private"), null);
        assert.ok(!(await result.text()).includes("private provider body"));
      }
    } finally { await proxy.close(); }
  });

  for (const provider of ["custom", "openrouter", "nvidia"]) {
    await assertContractCase("FR-RUNTIME-008: " + provider + " shutdown cancels a request before upstream headers", async () => {
      const upstream = new FakeStalledProviderHttp(true), adapter = await start(provider, upstream);
      const request = fetch(adapter.root + "/v1/chat/completions", { method: "POST", headers,
        body: JSON.stringify({ model: adapter.model, messages: [] }) }).catch(() => undefined);
      try {
        await upstream.started.promise;
        assert.equal((await fetch(adapter.root + "/shutdown", { method: "POST", headers })).status, 204);
        await upstream.aborted.promise;
        await adapter.done;
        await request;
      } finally {
        await fetch(adapter.root + "/shutdown", { method: "POST", headers }).catch(() => undefined);
        await adapter.done;
      }
    });
    for (const ending of ["shutdown", "disconnect"]) {
      await assertContractCase("FR-RUNTIME-008: " + provider + " cancels streamed upstream on " + ending, async () => {
        const upstream = new FakeStalledProviderHttp(), adapter = await start(provider, upstream);
        const client = new AbortController();
        try {
          const response = await fetch(adapter.root + "/v1/chat/completions", { method: "POST", headers,
            body: JSON.stringify({ model: adapter.model, messages: [], stream: true }), signal: client.signal });
          await response.body.getReader().read();
          await upstream.started.promise;
          assert.equal(upstream.calls[0].init.redirect, "error");
          if (ending === "disconnect") client.abort();
          else assert.equal((await fetch(adapter.root + "/shutdown", { method: "POST", headers })).status, 204);
          await upstream.aborted.promise;
          await upstream.cancelled.promise;
        } finally {
          client.abort();
          await fetch(adapter.root + "/shutdown", { method: "POST", headers }).catch(() => undefined);
          await adapter.done;
        }
      });
    }
  }
  await assertContractCase("FR-RUNTIME-005/008: shared core rejects cross-origin access and closes stalled requests on parent loss", async () => {
    const upstream = new FakeStalledProviderHttp();
    const proxy = await startProviderHttpProxy({
      routeToken, parentPid: 2147483647, fetchImpl: upstream.fetch,
      route: () => ({ url: "http://fake.invalid", method: "GET", headers: {} }),
      failure: () => ({ status: 502, code: "TEST_FAILURE", message: "test" }),
    });
    try {
      assert.equal((await fetch(proxy.baseUrl, { headers: { ...headers, Origin: "http://example.invalid" } })).status, 401);
      assert.equal(upstream.calls.length, 0);
      await proxy.close();
      assert.equal(proxy.close(), proxy.close(), "cleanup is idempotent");
    } finally { await proxy.close(); }
    // Parent monitoring uses the same close operation; fake time avoids a ten-second test wait.
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const parentProxy = await startProviderHttpProxy({ routeToken, parentPid: 2147483647, fetchImpl: upstream.fetch,
        route: () => { throw new ProviderHttpError(404, "TEST_NOT_FOUND"); },
        failure: () => ({ status: 502, code: "TEST_FAILURE", message: "test" }) });
      mock.timers.tick(10_000);
      await parentProxy.closed;
    } finally { mock.timers.reset(); }
  });

  await assertContractCase("P10ACPREVIEW-01/FR-RUNTIME-008: a long conversation reaches the provider; only a request past 16 MiB is refused", async () => {
    const sizes = [];
    const proxy = await startProviderHttpProxy({ routeToken,
      fetchImpl: async () => new Response(JSON.stringify({ choices: [] }), { headers: { "content-type": "application/json" } }),
      route: (_method, _path, body) => { sizes.push(body.length); return { url: "http://fake.invalid/v1/chat/completions", method: "POST", headers: {}, body }; },
      failure: () => ({ status: 502, code: "TEST_FAILURE", message: "test" }) });
    try {
      // About 1M tokens of history, past the old 2 MiB bound; a 1M-token window compacts only near it.
      const history = JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(5 * 1024 * 1024) }] });
      assert.equal((await fetch(proxy.baseUrl + "/chat/completions", { method: "POST", headers, body: history })).status, 200);
      const tooLarge = await fetch(proxy.baseUrl + "/chat/completions", { method: "POST", headers, body: "x".repeat(16 * 1024 * 1024 + 1) });
      assert.equal(tooLarge.status, 413);
      assert.equal((await tooLarge.json()).error.code, "PROVIDER_REQUEST_TOO_LARGE");
      assert.deepEqual(sizes, [history.length], "the refused request never reached the provider");
      const sendMedia = (path, bytes) => fetch(proxy.baseUrl + path, { method: "POST",
        headers: { ...headers, "X-Orchestra-Media-Project": "1" }, body: Buffer.alloc(bytes, 120) });
      assert.equal((await sendMedia("/chat/completions", 17 * 1024 * 1024)).status, 200);
      assert.equal((await sendMedia("/chat/completions", 64 * 1024 * 1024 + 1)).status, 413);
      assert.equal((await sendMedia("/images/generations", 17 * 1024 * 1024)).status, 413);
      assert.deepEqual(sizes, [history.length, 17 * 1024 * 1024]);
    } finally { await proxy.close(); }
  });
}
